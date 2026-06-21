const express = require('express');
const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');
const admin = require('firebase-admin');
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

// ── 1. INFRASTRUCTURE & BACKEND INITIALIZATION ─────────────────
const app = express();
app.use(express.json());

// Initialize Firebase Admin SDK
// FIX: wrap JSON.parse in a try/catch with a clear error message instead
// of letting a malformed FIREBASE_SERVICE_ACCOUNT env var crash with a
// confusing "Cannot read properties of undefined (reading 'cert')" error
// further down. This makes the real problem (bad/missing env var) obvious
// immediately in the Render logs.
let firebaseInitialized = false;
if (process.env.FIREBASE_SERVICE_ACCOUNT) {
  try {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!serviceAccount || !serviceAccount.private_key || !serviceAccount.client_email) {
      throw new Error(
        'Parsed JSON is missing required fields (private_key, client_email). The service account JSON may be incomplete or malformed.'
      );
    }
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
    firebaseInitialized = true;
    console.log('✅ Firebase Admin initialized from FIREBASE_SERVICE_ACCOUNT env var.');
  } catch (err) {
    console.error('❌ FATAL: Failed to parse/use FIREBASE_SERVICE_ACCOUNT env var.');
    console.error('   Error:', err.message);
    console.error('   Make sure the Render environment variable contains the EXACT raw JSON');
    console.error('   from your Firebase service account file, including the surrounding { }.');
    process.exit(1);
  }
} else {
  console.warn('⚠️  FIREBASE_SERVICE_ACCOUNT not set — attempting default credentials (likely to fail outside Google Cloud).');
  try {
    admin.initializeApp({
      projectId: 'adirinidi',
    });
    firebaseInitialized = true;
  } catch (err) {
    console.error('❌ FATAL: Could not initialize Firebase Admin without FIREBASE_SERVICE_ACCOUNT.');
    console.error('   Error:', err.message);
    process.exit(1);
  }
}
const firestore = admin.firestore();

const BUCKET_NAME = process.env.R2_BUCKET_NAME || 'adirindi-media';
const ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;

// FIX: shared-secret webhook auth — anyone who finds this URL should not
// be able to trigger transcoding (and the compute cost) on your dime.
// Set TRANSCODER_WEBHOOK_SECRET in Render's environment variables, and
// have the caller (your Worker, or your app's admin approval flow) send
// it as a header.
const WEBHOOK_SECRET = process.env.TRANSCODER_WEBHOOK_SECRET;

if (!ACCOUNT_ID || !ACCESS_KEY_ID || !SECRET_ACCESS_KEY) {
  console.error('❌ Missing required R2 environment variables. Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY.');
}
if (!WEBHOOK_SECRET) {
  console.error('⚠️  TRANSCODER_WEBHOOK_SECRET is not set — the /transcode endpoint will reject all requests until this is configured.');
}

// Connect to Cloudflare R2 via the S3-compatible API
const r2Client = new S3Client({
  region: 'auto',
  endpoint: `https://${ACCOUNT_ID}.r2.cloudflarestorage.com`,
  credentials: {
    accessKeyId: ACCESS_KEY_ID,
    secretAccessKey: SECRET_ACCESS_KEY,
  },
});

// ── Helper: download a file from R2 to local disk ──────────────
const downloadFileFromR2 = async (bucketKey, localDestinationPath) => {
  const command = new GetObjectCommand({ Bucket: BUCKET_NAME, Key: bucketKey });
  const response = await r2Client.send(command);

  return new Promise((resolve, reject) => {
    const writeStream = fs.createWriteStream(localDestinationPath);
    response.Body.pipe(writeStream);
    response.Body.on('error', reject);
    writeStream.on('finish', resolve);
    writeStream.on('error', reject);
  });
};

// ── Helper: upload every file in a local directory to R2 ───────
const uploadDirectoryToR2 = async (localDir, remoteFolderKey) => {
  const filenames = fs.readdirSync(localDir);
  for (const filename of filenames) {
    const localFilePath = path.join(localDir, filename);
    if (fs.statSync(localFilePath).isDirectory()) continue; // skip nested dirs, shouldn't be any

    const fileStream = fs.createReadStream(localFilePath);
    const remoteKey = `${remoteFolderKey}/${filename}`;

    let contentType = 'application/octet-stream';
    if (filename.endsWith('.m3u8')) contentType = 'application/x-mpegURL';
    if (filename.endsWith('.ts')) contentType = 'video/MP2T';

    await r2Client.send(
      new PutObjectCommand({
        Bucket: BUCKET_NAME,
        Key: remoteKey,
        Body: fileStream,
        ContentType: contentType,
        CacheControl: 'public, max-age=31536000',
      })
    );
  }
};

// ── Helper: probe source video to get its height, so we never
// upscale a low-res source (e.g. don't generate a fake "720p"
// rendition from a 480p source file) ────────────────────────────
const getSourceHeight = (inputPath) => {
  try {
    const output = execSync(
      `ffprobe -v error -select_streams v:0 -show_entries stream=height -of csv=p=0 "${inputPath}"`
    ).toString().trim();
    return parseInt(output, 10) || 0;
  } catch (e) {
    console.warn('⚠️  Could not probe source resolution, defaulting to allow all renditions:', e.message);
    return 99999; // assume high-res source if probing fails — safer than blocking renditions
  }
};

// ── Adaptive bitrate rendition ladder ───────────────────────────
// Each entry: name (used in folder/playlist naming), target height,
// and a reasonable video bitrate for that resolution. Renditions
// taller than the source are skipped automatically.
const RENDITION_LADDER = [
  { name: '480p', height: 480, videoBitrate: '800k', maxrate: '856k', bufsize: '1200k', audioBitrate: '96k' },
  { name: '720p', height: 720, videoBitrate: '2000k', maxrate: '2140k', bufsize: '3000k', audioBitrate: '128k' },
];

// ── 2. TRANSCODE ENDPOINT ───────────────────────────────────────
// FIX: renamed from /transcode-approval to /transcode — this service's
// only job is "take a raw video, produce HLS, write the new URL back".
// It does NOT set approval status; that stays owned by your existing
// admin approval flow in content.service.ts. This avoids two different
// systems both claiming to control "is this episode live".
app.post('/transcode', async (req, res) => {
  // ── Auth check ─────────────────────────────────────────────
  const providedSecret = req.headers['x-webhook-secret'];
  if (!WEBHOOK_SECRET || providedSecret !== WEBHOOK_SECRET) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing webhook secret.' });
  }

  const { episodeId, rawVideoKey, folder } = req.body;

  if (!episodeId || !rawVideoKey) {
    return res.status(400).json({ error: 'Missing parameters: episodeId and rawVideoKey are required.' });
  }

  // FIX: folder is now a parameter instead of hardcoded 'movies' — pass
  // the same folder the original upload used ('series' | 'movies' |
  // 'reels' | 'episodes'), so HLS output lands in the matching place
  // instead of everything being mislabeled as a movie.
  const resolvedFolder = (folder || 'episodes').replace(/[^a-z0-9_-]/gi, '');

  const inputLocalPath = path.join('/tmp', `raw_input_${episodeId}.mp4`);
  const outputLocalDir = path.join('/tmp', `hls_out_${episodeId}`);

  try {
    console.log(`\n⚡ TRANSCODE START — episode=${episodeId} folder=${resolvedFolder}`);

    if (!fs.existsSync(outputLocalDir)) {
      fs.mkdirSync(outputLocalDir, { recursive: true });
    }

    // A. Download source video from R2
    console.log(`📥 Downloading source: ${rawVideoKey}`);
    await downloadFileFromR2(rawVideoKey, inputLocalPath);
    console.log('✅ Source downloaded.');

    // B. Probe source resolution so we don't upscale
    const sourceHeight = getSourceHeight(inputLocalPath);
    const renditions = RENDITION_LADDER.filter((r) => r.height <= sourceHeight);
    if (renditions.length === 0) {
      // Source is smaller than our smallest rung — still produce one
      // rendition at the source's own size rather than failing outright.
      renditions.push(RENDITION_LADDER[0]);
    }
    console.log(`🎯 Source height: ${sourceHeight}px — generating renditions: ${renditions.map((r) => r.name).join(', ')}`);

    // C. Run FFmpeg once, producing all renditions + a master playlist
    // in a single pass using the HLS muxer's variant-stream-map feature.
    const varStreamMap = renditions.map((_, i) => `v:${i},a:${i}`).join(' ');

    const filterParts = renditions
      .map((r, i) => `[0:v]scale=-2:${r.height}[v${i}out]`)
      .join('; ');

    const mapAndCodecParts = renditions
      .flatMap((r, i) => [
        `-map [v${i}out]`,
        `-map a:0`,
        `-c:v:${i} libx264`,
        `-b:v:${i} ${r.videoBitrate}`,
        `-maxrate:v:${i} ${r.maxrate}`,
        `-bufsize:v:${i} ${r.bufsize}`,
        `-c:a:${i} aac`,
        `-b:a:${i} ${r.audioBitrate}`,
      ])
      .join(' ');

    const ffmpegCommand = [
      `ffmpeg -y`,
      `-i "${inputLocalPath}"`,
      `-filter_complex "${filterParts}"`,
      mapAndCodecParts,
      `-profile:v:0 main -level 3.0`,
      `-f hls`,
      `-hls_time 6`,
      `-hls_playlist_type vod`,
      `-hls_flags independent_segments`,
      `-hls_segment_type mpegts`,
      `-hls_segment_filename "${path.join(outputLocalDir, '%v_segment_%03d.ts')}"`,
      `-master_pl_name "master.m3u8"`,
      `-var_stream_map "${varStreamMap}"`,
      `"${path.join(outputLocalDir, '%v.m3u8')}"`,
    ].join(' ');

    console.log('🎬 Running FFmpeg (this can take a few minutes for longer videos)...');
    execSync(ffmpegCommand, { stdio: 'inherit' });
    console.log('✅ Transcoding complete — adaptive HLS renditions generated.');

    // D. Upload all generated files back to R2
    console.log('📡 Uploading HLS output to R2...');
    const destinationFolderKey = `${resolvedFolder}/${episodeId}/hls`;
    await uploadDirectoryToR2(outputLocalDir, destinationFolderKey);
    console.log('✅ HLS output uploaded.');

    // E. Update ONLY the videoURL field — approval status is owned
    // elsewhere (content.service.ts's approveContent()), not here.
    console.log('💾 Updating Firestore videoURL...');
    const targetDocRef = firestore.collection('episodes').doc(episodeId);
    await targetDocRef.update({
      videoURL: `${destinationFolderKey}/master.m3u8`,
      transcodeStatus: 'ready',
      transcodedAt: admin.firestore.FieldValue.serverTimestamp(),
    });

    console.log(`✨ DONE — episode ${episodeId} HLS ready.`);
    return res.status(200).json({
      status: 'success',
      episodeId,
      videoURL: `${destinationFolderKey}/master.m3u8`,
      renditions: renditions.map((r) => r.name),
    });
  } catch (error) {
    console.error('❌ Transcode pipeline failure:', error.message);

    // Best-effort: mark the episode so your app can show a fallback or
    // retry, instead of silently leaving it in an unknown state.
    try {
      await firestore.collection('episodes').doc(episodeId).update({
        transcodeStatus: 'error',
        transcodeError: error.message,
      });
    } catch (_) {
      // ignore — we're already in an error path, don't let this throw further
    }

    return res.status(500).json({ error: `Transcoding failed: ${error.message}` });
  } finally {
    // F. Clean up local temp files regardless of outcome
    console.log('🧹 Cleaning up temp files...');
    if (fs.existsSync(inputLocalPath)) fs.unlinkSync(inputLocalPath);
    if (fs.existsSync(outputLocalDir)) fs.rmSync(outputLocalDir, { recursive: true, force: true });
  }
});

// ── Health check — useful for Render and for manual verification ──
app.get('/', (req, res) => {
  res.status(200).json({ status: 'online', service: 'adirindi-transcoder' });
});

// ── 3. PORT — Render injects PORT automatically; default to 10000
// (Render's common convention) for local testing.
const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
  console.log(`🌐 Transcoder service listening on port ${PORT}`);
});