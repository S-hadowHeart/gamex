const express = require('express');
const http = require('http');
const { WebSocketServer } = require('ws');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static'); // bundled binary, no manual install
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const HLS_DIR = path.join(__dirname, 'hls');

function cleanHls() {
  fs.mkdirSync(HLS_DIR, { recursive: true });
  for (const f of fs.readdirSync(HLS_DIR)) fs.unlinkSync(path.join(HLS_DIR, f));
}
cleanHls();

const app = express();

app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  next();
});

app.use(
  '/hls',
  express.static(HLS_DIR, {
    setHeaders: (res, p) => {
      if (p.endsWith('.m3u8')) {
        res.set('Content-Type', 'application/vnd.apple.mpegurl');
        res.set('Cache-Control', 'no-cache');
      } else if (p.endsWith('.ts')) {
        res.set('Content-Type', 'video/mp2t');
      }
    },
  })
);
app.use(express.static(path.join(__dirname, 'public')));

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ingest' });

let busy = false; // one broadcaster at a time

function startFfmpeg(codec) {
  // H.264 from the browser: copy it (very low CPU). Otherwise re-encode.
  const video =
    codec === 'h264'
      ? ['-c:v', 'copy']
      : [
          '-vf', 'scale=-2:720',
          '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
          '-pix_fmt', 'yuv420p', '-r', '30', '-g', '60', '-sc_threshold', '0',
        ];

  return spawn(
    ffmpegPath,
    [
      '-loglevel', 'warning',
      '-fflags', '+genpts',
      '-i', 'pipe:0',
      ...video,
      '-c:a', 'aac', '-b:a', '128k', '-ar', '44100',
      '-f', 'hls',
      '-hls_time', '2',
      '-hls_list_size', '6',
      '-hls_flags', 'delete_segments+independent_segments',
      '-hls_segment_filename', path.join(HLS_DIR, 'seg_%05d.ts'),
      path.join(HLS_DIR, 'stream.m3u8'),
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] }
  );
}

wss.on('connection', (ws) => {
  if (busy) {
    ws.close(1013, 'Another broadcast is already running');
    return;
  }
  busy = true;
  cleanHls();

  let ff = null;

  ws.on('message', (data, isBinary) => {
    if (!ff) {
      // first message is a small JSON hello: { codec: 'h264' | 'vp8' }
      if (isBinary) return;
      let codec = 'vp8';
      try { codec = JSON.parse(data.toString()).codec; } catch {}
      ff = startFfmpeg(codec);
      ff.stdin.on('error', () => {});
      ff.on('exit', () => { try { ws.close(); } catch {} });
      return;
    }
    if (ff.stdin.writable) ff.stdin.write(data);
  });

  ws.on('close', () => {
    busy = false;
    if (ff) {
      try { ff.stdin.end(); } catch {}
      setTimeout(() => ff.kill('SIGKILL'), 2000);
    }
  });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Listening on ${PORT}`);
});
