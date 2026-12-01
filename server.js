const express = require('express');
const multer = require('multer');
const archiver = require('archiver');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const WORK_DIR = process.env.WORK_DIR || path.join('/tmp', 'dcp_jobs');
const MAX_UPLOAD_MB = Number(process.env.MAX_UPLOAD_MB || 1500);
const DCP_THREADS = Math.max(1, Number(process.env.DCP_THREADS || 2));
const FACILITY = process.env.DCP_FACILITY || 'PMG';
const TARGET_PEAK_DB = Number(process.env.DCP_PEAK_DB || -10.2);
const VIDEO_FADE_SEC = Number(process.env.DCP_VIDEO_FADE_SEC || 1.0);
const AUDIO_FADE_FRAMES = Number(process.env.DCP_AUDIO_FADE_FRAMES || 6);

const jobs = new Map();
const queue = [];
let workerActive = false;

fs.mkdirSync(WORK_DIR, { recursive: true });

function runCmd(bin, args, cwd = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: cwd || undefined,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.on('error', (err) => reject(err));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function runCmdProgress(bin, args, onLine, cwd = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: cwd || undefined,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let bufOut = '';
    let bufErr = '';

    child.stdout.on('data', (d) => {
      const s = d.toString('utf8');
      stdout += s;
      bufOut += s;
      const lines = bufOut.split(/\r?\n/);
      bufOut = lines.pop() || '';
      for (const line of lines) {
        if (onLine) onLine(line, 'out');
      }
    });

    child.stderr.on('data', (d) => {
      const s = d.toString('utf8');
      stderr += s;
      bufErr += s;
      const lines = bufErr.split(/\r?\n|\r/);
      bufErr = lines.pop() || '';
      for (const line of lines) {
        if (onLine) onLine(line, 'err');
      }
    });

    child.on('error', (err) => reject(err));
    child.on('close', (code) => {
      if (bufOut && onLine) onLine(bufOut, 'out');
      if (bufErr && onLine) onLine(bufErr, 'err');
      resolve({ code, stdout, stderr });
    });
  });
}

async function findBinary(candidates) {
  for (const c of candidates) {
    try {
      await fsp.access(c, fs.constants.X_OK);
      return c;
    } catch {}
  }
  const checker = process.platform === 'win32' ? 'where' : 'which';
  for (const name of candidates.filter((x) => !x.includes('/') && !x.includes('\\'))) {
    try {
      const res = await runCmd(checker, [name]);
      if (res.code === 0 && res.stdout.trim()) {
        return res.stdout.trim().split(/\r?\n/)[0].trim();
      }
    } catch {}
  }
  return null;
}

async function resolveTools() {
  const ffmpeg = await findBinary([
    '/usr/bin/ffmpeg',
    'ffmpeg'
  ]);
  const ffprobe = await findBinary([
    '/usr/bin/ffprobe',
    'ffprobe'
  ]);
  const dcpCreate = await findBinary([
    '/usr/bin/dcpomatic2_create',
    '/usr/bin/dcpomatic_create',
    'dcpomatic2_create',
    'dcpomatic_create'
  ]);
  const dcpCli = await findBinary([
    '/usr/bin/dcpomatic2_cli',
    '/usr/bin/dcpomatic_cli',
    'dcpomatic2_cli',
    'dcpomatic_cli'
  ]);
  return { ffmpeg, ffprobe, dcpCreate, dcpCli };
}

function sanitizeBaseName(raw, fallback = 'Reklaamklipp') {
  const cleaned = String(raw || '')
    .replace(/\.(zip|mp4|mov|mxf|mkv|avi)$/i, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .trim();
  return cleaned || fallback;
}

function toAsciiSlug(name) {
  const map = {
    ä: 'a', Ä: 'a',
    ö: 'o', Ö: 'o', õ: 'o', Õ: 'o',
    ü: 'u', Ü: 'u',
    š: 's', Š: 's',
    ž: 'z', Ž: 'z'
  };
  const mapped = String(name || '').replace(/[äÄöÖõÕüÜšŠžŽ]/g, (ch) => map[ch] || ch);
  const slug = mapped.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+|_+$/g, '');
  return slug || 'Reklaamklipp';
}

function getScopeScaleToFit(inW, inH, sar) {
  const dispW = Number(inW || 1920) * Number(sar || 1);
  const dispH = Number(inH || 1080);
  const targetW = 2048;
  const targetH = 858;
  const inAspect = dispW / dispH;
  const targetAspect = targetW / targetH;

  if (Math.abs(inAspect - targetAspect) < 0.025) {
    return { scaledW: 2048, scaledH: 858, padX: 0, padY: 0 };
  }

  const scale = Math.min(targetW / dispW, targetH / dispH);
  let sw = Math.max(2, Math.round((dispW * scale) / 2) * 2);
  let sh = Math.max(2, Math.round((dispH * scale) / 2) * 2);
  if (sw > targetW) sw = targetW;
  if (sh > targetH) sh = targetH;

  const px = Math.floor((targetW - sw) / 4) * 2;
  const py = Math.floor((targetH - sh) / 4) * 2;
  return { scaledW: sw, scaledH: sh, padX: px, padY: py };
}

function getTimingConfig(fps, duration, videoFadeSec, audioFadeFrames) {
  let vFps = 'fps=24';
  let aTempo = '';
  let newDuration = duration;

  if (fps >= 24.85 && fps <= 25.15) {
    vFps = 'setpts=(25/24)*PTS,fps=24';
    aTempo = ',atempo=0.96';
    newDuration = duration * (25 / 24);
  } else if (fps >= 49.85 && fps <= 50.15) {
    vFps = 'fps=25,setpts=(25/24)*PTS,fps=24';
    aTempo = ',atempo=0.96';
    newDuration = duration * (25 / 24);
  }

  const vFadeDur = Math.max(0, Number(videoFadeSec || 0));
  const vFadeStart = Math.max(0, newDuration - vFadeDur);
  const vFadeChain = vFadeDur > 0.001
    ? `,fade=t=in:st=0:d=${vFadeDur.toFixed(3)},fade=t=out:st=${vFadeStart.toFixed(3)}:d=${vFadeDur.toFixed(3)}`
    : '';

  const aFadeSec = Math.max(0, Number(audioFadeFrames || 0) / 24);
  const aFadeStart = Math.max(0, newDuration - aFadeSec);
  const aFadeChain = aFadeSec > 0.001
    ? `,afade=t=in:st=0:d=${aFadeSec.toFixed(3)},afade=t=out:st=${aFadeStart.toFixed(3)}:d=${aFadeSec.toFixed(3)}`
    : '';

  return { vFps, aTempo, newDuration, vFadeChain, aFadeChain };
}

async function getMediaInfo(ffprobeBin, inputFile) {
  const res = await runCmd(ffprobeBin, [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    inputFile
  ]);
  if (res.code !== 0 || !res.stdout.trim()) {
    throw new Error('Videofaili ei õnnestunud lugeda. Veendu, et fail on kehtiv video.');
  }
  const data = JSON.parse(res.stdout);
  const streams = Array.isArray(data.streams) ? data.streams : [];
  let vStreams = streams.filter((s) => s.codec_type === 'video' && (!s.disposition || s.disposition.attached_pic !== 1));
  if (vStreams.length === 0) {
    vStreams = streams.filter((s) => s.codec_type === 'video');
  }
  const aStreams = streams.filter((s) => s.codec_type === 'audio');

  if (vStreams.length === 0) {
    throw new Error('Failis puudub videopilt.');
  }

  const v = vStreams[0];
  const width = Number(v.width || 1920);
  const height = Number(v.height || 1080);

  let sar = 1.0;
  if (v.sample_aspect_ratio && /^\d+:\d+$/.test(v.sample_aspect_ratio)) {
    const [sn, sd] = v.sample_aspect_ratio.split(':').map(Number);
    if (sn > 0 && sd > 0) sar = sn / sd;
  }

  const fpsStr = (v.avg_frame_rate && v.avg_frame_rate !== '0/0' && v.avg_frame_rate !== '0')
    ? v.avg_frame_rate
    : (v.r_frame_rate || '25/1');
  let fps = 25.0;
  if (/^\d+\/\d+$/.test(fpsStr)) {
    const [fn, fd] = fpsStr.split('/').map(Number);
    if (fd > 0) fps = fn / fd;
  }

  let duration = Number(v.duration || 0);
  if (!(duration > 0.1) && data.format && data.format.duration) {
    duration = Number(data.format.duration || 0);
  }
  if (!(duration > 2.2)) {
    throw new Error('Klipp on liiga lühike (peab olema vähemalt ~3 sekundit).');
  }

  return { width, height, sar, fps, duration, audioStreams: aStreams };
}

async function measurePeakDb(ffmpegBin, wavPath, chIdx = null) {
  const af = chIdx === null ? 'volumedetect' : `pan=mono|c0=c${chIdx},volumedetect`;
  const res = await runCmd(ffmpegBin, [
    '-hide_banner', '-nostats', '-y', '-i', wavPath, '-af', af, '-f', 'null', '-'
  ]);
  const m = res.stderr.match(/max_volume:\s*([-\d.]+)\s*dB/);
  return m ? Number(m[1]) : null;
}

async function prepareCinemaAudioWav(ffmpegBin, inFile, info, timing, targetPeakDb, jobDir, onProgress) {
  const rawWav = path.join(jobDir, 'audio_31_raw.wav');
  const normWav = path.join(jobDir, 'audio_31_norm.wav');
  const hasAudio = info.audioStreams.length > 0;
  const totalSec = Math.max(1, timing.newDuration);

  const onLine = (line) => {
    const m = line.match(/out_time_us=(\d+)/);
    if (m && onProgress) {
      const doneSec = Number(m[1]) / 1000000;
      onProgress(Math.min(1, doneSec / totalSec));
    }
  };

  if (!hasAudio) {
    // Kui suvalisel klipil heli puudub, lisa kinostandardile vastav vaikne rada
    const durStr = totalSec.toFixed(3);
    const resSilent = await runCmdProgress(ffmpegBin, [
      '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
      '-f', 'lavfi', '-i', `anullsrc=channel_layout=5.1:sample_rate=48000`,
      '-t', durStr,
      '-c:a', 'pcm_s24le', '-ar', '48000',
      rawWav
    ], onLine);
    if (resSilent.code !== 0) {
      throw new Error('Vaikse heliraja genereerimine ebaõnnestus.');
    }
    return { wavPath: rawWav, measuredPeak: null, gainApplied: 0, note: 'Helirada puudus -> lisatud vaikne 3.1/5.1 rada' };
  }

  const firstCh = Number(info.audioStreams[0].channels || 2);
  let note = '3.1 heli (L, R, C, Lfe sees; Ls ja Rs väljas)';

  if (firstCh >= 4) {
    const af = `aresample=48000${timing.aTempo},pan=5.1|c0=c0|c1=c1|c2=c2|c3=c3|c4=0*c0|c5=0*c0${timing.aFadeChain}`;
    const res = await runCmdProgress(ffmpegBin, [
      '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
      '-i', inFile, '-vn', '-af', af, '-c:a', 'pcm_s24le', '-ar', '48000', rawWav
    ], onLine);
    if (res.code !== 0) throw new Error('Mitmekanalilise heli ettevalmistamine ebaõnnestus.');
  } else if (firstCh === 1 && info.audioStreams.length >= 6) {
    const fc = `[0:a:0][0:a:1][0:a:2][0:a:3][0:a:4][0:a:5]amerge=inputs=6,aresample=48000${timing.aTempo},pan=5.1|c0=c0|c1=c1|c2=c2|c3=c3|c4=0*c0|c5=0*c0${timing.aFadeChain}[a_out]`;
    const res = await runCmdProgress(ffmpegBin, [
      '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
      '-i', inFile, '-filter_complex', fc, '-map', '[a_out]', '-vn', '-c:a', 'pcm_s24le', '-ar', '48000', rawWav
    ], onLine);
    if (res.code !== 0) throw new Error('6 mono heliraja ühendamine ebaõnnestus.');
  } else if (firstCh === 1 && info.audioStreams.length < 2) {
    const af = `aresample=48000${timing.aTempo},pan=5.1|c0=c0|c1=c0|c2=0.707*c0|c3=0.5*c0|c4=0*c0|c5=0*c0${timing.aFadeChain}`;
    const res = await runCmdProgress(ffmpegBin, [
      '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
      '-i', inFile, '-vn', '-af', af, '-c:a', 'pcm_s24le', '-ar', '48000', rawWav
    ], onLine);
    if (res.code !== 0) throw new Error('Monoheli ettevalmistamine ebaõnnestus.');
    note = 'Monoheli suunatud L, R, C, Lfe peale (Ls/Rs väljas)';
  } else {
    const extWav = path.join(jobDir, 'audio_extracted.wav');
    if (firstCh === 1 && info.audioStreams.length >= 2) {
      const fcExt = `[0:a:0][0:a:1]amerge=inputs=2,aresample=48000${timing.aTempo}[a_st]`;
      const resExt = await runCmdProgress(ffmpegBin, [
        '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
        '-i', inFile, '-filter_complex', fcExt, '-map', '[a_st]', '-vn', '-c:a', 'pcm_s24le', '-ar', '48000', extWav
      ], onLine);
      if (resExt.code !== 0) throw new Error('Kahe mono heliraja lugemine ebaõnnestus.');
    } else {
      const afExt = `aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo${timing.aTempo}`;
      const resExt = await runCmdProgress(ffmpegBin, [
        '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
        '-i', inFile, '-vn', '-af', afExt, '-c:a', 'pcm_s24le', '-ar', '48000', extWav
      ], onLine);
      if (resExt.code !== 0) throw new Error('Stereoheli lugemine ebaõnnestus.');
    }

    const pkL = await measurePeakDb(ffmpegBin, extWav, 0);
    const pkR = await measurePeakDb(ffmpegBin, extWav, 1);

    let panExpr = 'pan=5.1|c0=c0|c1=c1|c2=0.707*c0+0.707*c1|c3=0.5*c0+0.5*c1|c4=0*c0|c5=0*c0';
    if (pkL !== null && pkR !== null) {
      if (pkL > -55 && pkR < -70) {
        panExpr = 'pan=5.1|c0=c0|c1=c0|c2=0.707*c0|c3=0.5*c0|c4=0*c0|c5=0*c0';
        note = 'Parem kanal tühi -> vasak kanal suunatud L, R, C, Lfe peale';
      } else if (pkR > -55 && pkL < -70) {
        panExpr = 'pan=5.1|c0=c1|c1=c1|c2=0.707*c1|c3=0.5*c1|c4=0*c1|c5=0*c1';
        note = 'Vasak kanal tühi -> parem kanal suunatud L, R, C, Lfe peale';
      }
    }

    const resMix = await runCmd(ffmpegBin, [
      '-hide_banner', '-nostats', '-y',
      '-i', extWav, '-af', `${panExpr}${timing.aFadeChain}`, '-c:a', 'pcm_s24le', '-ar', '48000', rawWav
    ]);
    await fsp.rm(extWav, { force: true });
    if (resMix.code !== 0) throw new Error('3.1 helimaatriksi loomine ebaõnnestus.');
  }

  const measuredPeak = await measurePeakDb(ffmpegBin, rawWav, null);
  let gainApplied = 0;
  let finalWav = rawWav;

  if (measuredPeak !== null) {
    gainApplied = targetPeakDb - measuredPeak;
    if (Math.abs(gainApplied) > 0.02) {
      const resNorm = await runCmd(ffmpegBin, [
        '-hide_banner', '-nostats', '-y',
        '-i', rawWav, '-af', `volume=${gainApplied.toFixed(2)}dB`, '-c:a', 'pcm_s24le', '-ar', '48000', normWav
      ]);
      if (resNorm.code === 0) {
        finalWav = normWav;
        await fsp.rm(rawWav, { force: true });
      }
    }
  }

  return { wavPath: finalWav, measuredPeak, gainApplied, note };
}

async function updateDcpMetadata(projectDir, facilityCode, j2kBwMbps, dcpName) {
  const metaPath = path.join(projectDir, 'metadata.xml');
  try {
    let xml = await fsp.readFile(metaPath, 'utf8');
    if (dcpName) {
      xml = xml.replace(/<Name>[\s\S]*?<\/Name>/, `<Name>${dcpName}</Name>`);
    }
    if (facilityCode) {
      xml = xml.replace(/<Facility>[\s\S]*?<\/Facility>/g, `<Facility>${facilityCode}</Facility>`);
    }
    xml = xml.replace(/<Container>[\s\S]*?<\/Container>/, '<Container>239</Container>');
    xml = xml.replace(/<DCPContentType>[\s\S]*?<\/DCPContentType>/, '<DCPContentType>ADV</DCPContentType>');
    xml = xml.replace(/<VideoFrameRate>[\s\S]*?<\/VideoFrameRate>/, '<VideoFrameRate>24</VideoFrameRate>');
    xml = xml.replace(/<Interop>[\s\S]*?<\/Interop>/, '<Interop>0</Interop>');
    xml = xml.replace(/<UseISDCFName>[\s\S]*?<\/UseISDCFName>/, '<UseISDCFName>1</UseISDCFName>');
    const bwBps = String(Number(j2kBwMbps || 150) * 1000000);
    xml = xml.replace(/<J2KBandwidth>[\s\S]*?<\/J2KBandwidth>/, `<J2KBandwidth>${bwBps}</J2KBandwidth>`);
    xml = xml.replace(/<VideoBitRate>[\s\S]*?<\/VideoBitRate>/, `<VideoBitRate>${bwBps}</VideoBitRate>`);
    await fsp.writeFile(metaPath, xml, 'utf8');
  } catch {}
}

async function findAssetMapDir(rootDir) {
  const entries = await fsp.readdir(rootDir, { withFileTypes: true });
  for (const e of entries) {
    if (e.isFile() && /^ASSETMAP/i.test(e.name)) {
      return rootDir;
    }
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      const found = await findAssetMapDir(path.join(rootDir, e.name));
      if (found) return found;
    }
  }
  return null;
}

function zipFolder(sourceFolder, destZipPath) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(destZipPath);
    const archive = archiver('zip', { zlib: { level: 1 } });
    out.on('close', () => resolve());
    out.on('error', reject);
    archive.on('error', reject);
    archive.pipe(out);
    const folderName = path.basename(sourceFolder);
    archive.directory(sourceFolder, folderName);
    archive.finalize();
  });
}

function setJob(job, patch) {
  Object.assign(job, patch, { updatedAt: Date.now() });
}

async function processJob(jobId) {
  const job = jobs.get(jobId);
  if (!job) return;

  const jobDir = path.join(WORK_DIR, jobId);
  await fsp.mkdir(jobDir, { recursive: true });

  try {
    setJob(job, { status: 'processing', step: 'Tööriistade kontroll...', progress: 5 });
    const tools = await resolveTools();
    if (!tools.ffmpeg || !tools.ffprobe) {
      throw new Error('Serveris puudub FFmpeg/FFprobe.');
    }
    if (!tools.dcpCreate || !tools.dcpCli) {
      throw new Error('Serveris puudub DCP-o-matic 2 mootor (dcpomatic2_create / dcpomatic2_cli).');
    }

    const safeBase = sanitizeBaseName(job.customName || path.parse(job.originalName).name);
    const asciiSlug = toAsciiSlug(safeBase);
    const totalSec = Math.max(1, job.info ? job.info.duration : 20);

    setJob(job, { step: '1/3: 3.1 heli ja valjuse (-10.20 dB) seadistamine...', progress: 10 });
    const info = await getMediaInfo(tools.ffprobe, job.uploadPath);
    job.info = info;
    const fit = getScopeScaleToFit(info.width, info.height, info.sar);
    const timing = getTimingConfig(info.fps, info.duration, VIDEO_FADE_SEC, AUDIO_FADE_FRAMES);

    const audioRes = await prepareCinemaAudioWav(
      tools.ffmpeg,
      job.uploadPath,
      info,
      timing,
      TARGET_PEAK_DB,
      jobDir,
      (ratio) => {
        setJob(job, { progress: Math.round(10 + ratio * 15) });
      }
    );

    setJob(job, { step: '2/3: Pildi kohandamine kinoekraanile (24 fps Scope) & MP4 eelvaade...', progress: 28 });
    const masterMov = path.join(jobDir, `${asciiSlug}_dcp_master.mov`);
    const vfClean = `${timing.vFps},scale=${fit.scaledW}:${fit.scaledH}:flags=bicubic,format=yuv420p,pad=2048:858:${fit.padX}:${fit.padY}:black,setsar=1${timing.vFadeChain}`;

    const resVid = await runCmdProgress(tools.ffmpeg, [
      '-hide_banner', '-nostats', '-progress', 'pipe:1', '-y',
      '-threads', String(DCP_THREADS),
      '-i', job.uploadPath,
      '-i', audioRes.wavPath,
      '-map', '0:v:0', '-map', '1:a:0',
      '-vf', vfClean,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '15',
      '-maxrate', '30M', '-bufsize', '30M',
      '-threads', String(DCP_THREADS),
      '-x264-params', `threads=${DCP_THREADS}:rc-lookahead=10:sync-lookahead=2`,
      '-pix_fmt', 'yuv420p',
      '-c:a', 'copy',
      '-shortest',
      masterMov
    ], (line) => {
      const m = line.match(/out_time_us=(\d+)/);
      if (m) {
        const doneSec = Number(m[1]) / 1000000;
        const ratio = Math.min(1, doneSec / Math.max(1, timing.newDuration));
        setJob(job, { progress: Math.round(28 + ratio * 22) });
      }
    });

    await fsp.rm(audioRes.wavPath, { force: true });
    if (resVid.code !== 0) {
      throw new Error('Videopildi töötlemine ebaõnnestus.');
    }

    const previewPath = path.join(jobDir, `${safeBase}_eelvaade.mp4`);
    const resPrev = await runCmd(tools.ffmpeg, [
      '-hide_banner', '-nostats', '-y',
      '-i', masterMov,
      '-map', '0:v:0', '-map', '0:a:0',
      '-c:v', 'copy', '-ac', '2', '-c:a', 'aac', '-b:a', '256k', '-ar', '48000',
      '-movflags', '+faststart',
      previewPath
    ]);
    if (resPrev.code !== 0) {
      throw new Error('MP4 eelvaate loomine ebaõnnestus.');
    }

    setJob(job, { step: '3/3: DCP paketi loomine ja ZIP-failiks pakendamine...', progress: 52 });
    const projDir = path.join(jobDir, `${asciiSlug}_proj`);

    const helpCreate = await runCmd(tools.dcpCreate, ['--help']);
    const helpTxt = `${helpCreate.stdout}\n${helpCreate.stderr}`;
    const createArgs = ['-o', projDir, '-n', asciiSlug];
    if (/--container-ratio/.test(helpTxt)) createArgs.push('--container-ratio', '239');
    if (/--dcp-content-type/.test(helpTxt)) createArgs.push('--dcp-content-type', 'ADV');
    if (/--dcp-frame-rate/.test(helpTxt)) createArgs.push('--dcp-frame-rate', '24');
    if (/--audio-channels/.test(helpTxt)) createArgs.push('--audio-channels', '6');
    if (/--j2k-bandwidth/.test(helpTxt)) createArgs.push('--j2k-bandwidth', '150');
    if (/--twok/.test(helpTxt)) createArgs.push('--twok');
    if (/--no-encrypt/.test(helpTxt)) createArgs.push('--no-encrypt');
    if (/--standard/.test(helpTxt)) createArgs.push('--standard', 'SMPTE');
    else if (/--smpte/.test(helpTxt)) createArgs.push('--smpte');
    createArgs.push(masterMov);

    let resCreate = await runCmd(tools.dcpCreate, createArgs);
    if (resCreate.code !== 0) {
      await fsp.rm(projDir, { recursive: true, force: true });
      resCreate = await runCmd(tools.dcpCreate, ['-o', projDir, '-n', asciiSlug, masterMov]);
      if (resCreate.code !== 0) {
        throw new Error('DCP projekti loomine ebaõnnestus.');
      }
    }

    await updateDcpMetadata(projDir, FACILITY, 150, asciiSlug);

    const helpCli = await runCmd(tools.dcpCli, ['--help']);
    const cliHelpTxt = `${helpCli.stdout}\n${helpCli.stderr}`;
    const cliArgs = [];
    if (/--threads/.test(cliHelpTxt)) {
      cliArgs.push('--threads', String(DCP_THREADS));
    }
    cliArgs.push(projDir);

    const resCli = await runCmdProgress(tools.dcpCli, cliArgs, (line) => {
      const m = line.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
      if (m) {
        const pct = Math.max(0, Math.min(100, Number(m[1])));
        setJob(job, { progress: Math.round(52 + (pct / 100) * 40) });
      }
    });

    await fsp.rm(masterMov, { force: true });
    if (resCli.code !== 0) {
      throw new Error('DCP renderdamine ebaõnnestus.');
    }

    setJob(job, { step: 'Pakendan lõplikku ZIP-faili...', progress: 94 });
    const dcpFolder = (await findAssetMapDir(projDir)) || projDir;
    const zipPath = path.join(jobDir, `${safeBase}.zip`);
    await zipFolder(dcpFolder, zipPath);

    await fsp.rm(projDir, { recursive: true, force: true });
    await fsp.rm(job.uploadPath, { force: true });

    setJob(job, {
      status: 'done',
      step: 'Valmis!',
      progress: 100,
      zipFile: zipPath,
      zipDownloadName: `${safeBase}.zip`,
      previewFile: previewPath,
      previewDownloadName: `${safeBase}_eelvaade.mp4`,
      audioNote: audioRes.note
    });
  } catch (err) {
    try { await fsp.rm(jobDir, { recursive: true, force: true }); } catch {}
    setJob(job, {
      status: 'error',
      error: err && err.message ? err.message : 'Tundmatu tõrge töötlemisel.'
    });
  }
}

function pumpQueue() {
  if (workerActive || queue.length === 0) return;
  workerActive = true;
  const nextId = queue.shift();
  processJob(nextId).finally(() => {
    workerActive = false;
    pumpQueue();
  });
}

const upload = multer({
  dest: path.join(WORK_DIR, 'uploads'),
  limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 }
});

app.use(express.static(path.join(__dirname, 'public')));

app.post('/api/convert', upload.single('video'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Videofail jäi üles laadimata.' });
  }
  const jobId = crypto.randomUUID();
  const job = {
    id: jobId,
    status: 'queued',
    step: 'Ootel järjekorras...',
    progress: 2,
    originalName: req.file.originalname,
    customName: (req.body && req.body.name) ? String(req.body.name) : '',
    uploadPath: req.file.path,
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  jobs.set(jobId, job);
  queue.push(jobId);
  pumpQueue();
  res.json({ jobId });
});

app.get('/api/status/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Tööd ei leitud.' });
  res.json({
    id: job.id,
    status: job.status,
    step: job.step,
    progress: job.progress,
    error: job.error || null,
    ready: job.status === 'done',
    zipDownloadName: job.zipDownloadName || null,
    previewDownloadName: job.previewDownloadName || null
  });
});

app.get('/api/download/:id/zip', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !job.zipFile) {
    return res.status(404).send('ZIP-fail pole saadaval.');
  }
  try {
    await fsp.access(job.zipFile);
    res.download(job.zipFile, job.zipDownloadName);
  } catch {
    res.status(404).send('Fail on juba kustutatud.');
  }
});

app.get('/api/download/:id/preview', async (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.status !== 'done' || !job.previewFile) {
    return res.status(404).send('Eelvaade pole saadaval.');
  }
  try {
    await fsp.access(job.previewFile);
    res.download(job.previewFile, job.previewDownloadName);
  } catch {
    res.status(404).send('Fail on juba kustutatud.');
  }
});

// Automaatne koristamine (vanemad kui 2 tundi)
setInterval(async () => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  for (const [id, job] of jobs.entries()) {
    if (job.updatedAt < cutoff) {
      jobs.delete(id);
      await fsp.rm(path.join(WORK_DIR, id), { recursive: true, force: true }).catch(() => {});
      if (job.uploadPath) await fsp.rm(job.uploadPath, { force: true }).catch(() => {});
    }
  }
}, 15 * 60 * 1000);

app.listen(PORT, () => {
  console.log(`DCP Web Converter kuulab pordil ${PORT}`);
});