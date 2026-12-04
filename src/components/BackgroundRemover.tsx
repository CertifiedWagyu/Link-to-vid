import { useCallback, useEffect, useRef, useState } from 'react';
import fixWebmDuration from 'fix-webm-duration';

type Phase = 'idle' | 'loading' | 'ready' | 'processing' | 'done' | 'error';
type BgMode = 'green' | 'color' | 'blur' | 'image';

type MaskState = {
  w: number;
  h: number;
  history: Float32Array;
  tmp: Float32Array;
  output: Float32Array;
  hasPrev: boolean;
};

type RunContext = {
  recorder: MediaRecorder;
  stream: MediaStream;
  chunks: Blob[];
  cancelled: boolean;
  failed: boolean;
  mime: string;
  startedAt: number;
};

const MAX_UPLOAD_BYTES = 300 * 1024 * 1024;
const GREEN_SCREEN = '#00b140';

const BG_MODES: { id: BgMode; label: string; hint: string }[] = [
  { id: 'green', label: 'Green screen', hint: 'Chroma-key in any editor' },
  { id: 'color', label: 'Solid color', hint: 'Replace with one color' },
  { id: 'blur', label: 'Blurred', hint: 'Blur the original background' },
  { id: 'image', label: 'Image', hint: 'Use your own background' },
];

function even(n: number) {
  return Math.max(2, Math.round(n / 2) * 2);
}

function smoothstep(v: number) {
  const t = Math.min(1, Math.max(0, (v - 0.32) / 0.48));
  return t * t * (3 - 2 * t);
}

function pickMime() {
  const types = [
    'video/webm;codecs=vp9,opus',
    'video/webm;codecs=vp8,opus',
    'video/webm;codecs=vp9',
    'video/webm;codecs=vp8',
    'video/webm',
    'video/mp4',
  ];
  for (const t of types) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(t)) return t;
  }
  return '';
}

function bitrate(w: number, h: number) {
  const pixels = w * h;
  if (pixels > 1_600_000) return 8_000_000;
  if (pixels > 900_000) return 5_000_000;
  return 3_000_000;
}

function drawCover(ctx: CanvasRenderingContext2D, img: HTMLImageElement, w: number, h: number) {
  const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
  const dw = img.naturalWidth * scale;
  const dh = img.naturalHeight * scale;
  ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
}

// A 3x3 separable box blur hides hard/jagged mask edges without eroding the
// person. It is intentionally small so shoulders, hands and hair stay intact.
function boxBlur3(src: Float32Array, tmp: Float32Array, dst: Float32Array, w: number, h: number) {
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const left = x > 0 ? row + x - 1 : row + x;
      const right = x < w - 1 ? row + x + 1 : row + x;
      tmp[row + x] = (src[left] + src[row + x] + src[right]) / 3;
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const up = y > 0 ? row - w : row;
    const down = y < h - 1 ? row + w : row;
    for (let x = 0; x < w; x++) {
      dst[row + x] = (tmp[up + x] + tmp[row + x] + tmp[down + x]) / 3;
    }
  }
}

export default function BackgroundRemover() {
  const [file, setFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState('');
  const [mode, setMode] = useState<BgMode>('green');
  const [bgColor, setBgColor] = useState('#101828');
  const [bgImage, setBgImage] = useState<HTMLImageElement | null>(null);
  const [invert, setInvert] = useState(false);
  const [includeAudio, setIncludeAudio] = useState(true);
  const [maxDim, setMaxDim] = useState(720);
  const [resultUrl, setResultUrl] = useState<string | null>(null);
  const [resultExt, setResultExt] = useState('webm');
  const [resultSize, setResultSize] = useState(0);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const segmenterRef = useRef<import('@mediapipe/tasks-vision').ImageSegmenter | null>(null);
  const initRef = useRef<Promise<import('@mediapipe/tasks-vision').ImageSegmenter> | null>(null);
  const rafRef = useRef(0);
  const previewRafRef = useRef(0);
  const lastUiRef = useRef(0);
  const maskRef = useRef<MaskState | null>(null);
  const lastVideoTimeRef = useRef(-1);
  const lastInferenceAtRef = useRef(0);
  const lastTimestampRef = useRef(0);
  const runRef = useRef<RunContext | null>(null);
  const audioGraphRef = useRef<{
    ctx: AudioContext;
    dest: MediaStreamAudioDestinationNode;
  } | null>(null);
  const objectUrlRef = useRef<string | null>(null);
  const resultUrlRef = useRef<string | null>(null);
  const bgImageUrlRef = useRef<string | null>(null);
  const workRef = useRef<{
    mask?: HTMLCanvasElement;
    person?: HTMLCanvasElement;
    bg?: HTMLCanvasElement;
  }>({});

  useEffect(() => {
    return () => {
      cancelAnimationFrame(rafRef.current);
      cancelAnimationFrame(previewRafRef.current);
      if (runRef.current) {
        runRef.current.cancelled = true;
        try { runRef.current.recorder.stop(); } catch {}
        try { runRef.current.recorder.stream.getTracks().forEach((t) => t.stop()); } catch {}
      }
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
      if (bgImageUrlRef.current) URL.revokeObjectURL(bgImageUrlRef.current);
      try { segmenterRef.current?.close(); } catch {}
      try { audioGraphRef.current?.ctx.close(); } catch {}
    };
  }, []);

  const ensureSegmenter = useCallback(() => {
    if (segmenterRef.current) return Promise.resolve(segmenterRef.current);
    if (initRef.current) return initRef.current;
    initRef.current = (async () => {
      const vision = await import('@mediapipe/tasks-vision');
      const fileset = await vision.FilesetResolver.forVisionTasks('/mediapipe/wasm');
      const base = {
        modelAssetPath: '/models/selfie_multiclass_256x256.tflite',
        delegate: 'GPU' as const,
      };
      const options = {
        baseOptions: base,
        runningMode: 'VIDEO' as const,
        outputCategoryMask: true,
        outputConfidenceMasks: true,
      };
      let segmenter: import('@mediapipe/tasks-vision').ImageSegmenter;
      try {
        segmenter = await vision.ImageSegmenter.createFromOptions(fileset, options);
      } catch {
        segmenter = await vision.ImageSegmenter.createFromOptions(fileset, {
          ...options,
          baseOptions: { ...base, delegate: 'CPU' as const },
        });
      }
      segmenterRef.current = segmenter;
      return segmenter;
    })();
    return initRef.current;
  }, []);

  const resetMask = useCallback(() => {
    maskRef.current = null;
    lastVideoTimeRef.current = -1;
    lastInferenceAtRef.current = 0;
    lastTimestampRef.current = 0;
  }, []);

  const resetSegmenter = useCallback(() => {
    try { segmenterRef.current?.close(); } catch {}
    segmenterRef.current = null;
    initRef.current = null;
    resetMask();
  }, [resetMask]);

  const nextTimestamp = useCallback(() => {
    const ts = Math.max(lastTimestampRef.current + 1, performance.now());
    lastTimestampRef.current = ts;
    return ts;
  }, []);

  const outSize = useCallback((v: HTMLVideoElement) => {
    const scale = Math.min(1, maxDim / Math.max(v.videoWidth, v.videoHeight));
    return { w: even(v.videoWidth * scale), h: even(v.videoHeight * scale) };
  }, [maxDim]);

  const updateMask = useCallback((
    result: import('@mediapipe/tasks-vision').ImageSegmenterResult,
  ) => {
    const masks = result.confidenceMasks;
    const mask = masks?.[0];
    if (!mask) return false;

    const mw = mask.width;
    const mh = mask.height;
    const conf = mask.getAsFloat32Array();
    const count = Math.min(conf.length, mw * mh);
    const category = result.categoryMask?.getAsUint8Array();
    const categoryCount = category ? Math.min(category.length, count) : 0;

    let state = maskRef.current;
    if (!state || state.w !== mw || state.h !== mh) {
      state = {
        w: mw,
        h: mh,
        history: new Float32Array(mw * mh),
        tmp: new Float32Array(mw * mh),
        output: new Float32Array(mw * mh),
        hasPrev: false,
      };
      maskRef.current = state;
    }

    // Multiclass returns one softmax mask per class: background is index 0,
    // so every other class (hair, body, face, clothes, accessories) is the
    // person. The single-mask selfie model already returns person confidence.
    const backgroundFirst = masks.length > 1;
    const personProbability = (i: number) => {
      let raw = backgroundFirst ? 1 - conf[i] : conf[i];
      if (backgroundFirst && category && i < categoryCount) {
        // Background confidence alone is often uncertain on busy backgrounds.
        // Use the winning class as a prior so ambiguous pixels stay background.
        raw = category[i] === 0 ? Math.min(raw, 0.35) : Math.max(raw, 0.75);
      }
      return raw;
    };

    if (!state.hasPrev) {
      for (let i = 0; i < count; i++) {
        state.history[i] = personProbability(i);
      }
      state.hasPrev = true;
    } else {
      for (let i = 0; i < count; i++) {
        const raw = personProbability(i);
        const prev = state.history[i];
        const diff = Math.abs(raw - prev);
        // Keep up with real motion, but hold still edges steady so the cutout
        // does not flicker or shimmer frame to frame.
        const alpha = diff > 0.55 ? 0.82 : 0.52;
        state.history[i] = prev + (raw - prev) * alpha;
      }
    }

    boxBlur3(state.history, state.tmp, state.output, mw, mh);

    const maskCanvas = workRef.current.mask ?? (workRef.current.mask = document.createElement('canvas'));
    if (maskCanvas.width !== mw || maskCanvas.height !== mh) {
      maskCanvas.width = mw;
      maskCanvas.height = mh;
    }
    const mctx = maskCanvas.getContext('2d');
    if (!mctx) return false;
    const maskData = mctx.createImageData(mw, mh);
    for (let i = 0; i < mw * mh; i++) {
      const edge = smoothstep(state.output[i]);
      const a = invert ? 1 - edge : edge;
      const p = i * 4;
      maskData.data[p] = 255;
      maskData.data[p + 1] = 255;
      maskData.data[p + 2] = 255;
      maskData.data[p + 3] = Math.round(a * 255);
    }
    mctx.putImageData(maskData, 0, 0);
    return true;
  }, [invert]);

  const composite = useCallback((video: HTMLVideoElement, w: number, h: number) => {
    const out = canvasRef.current;
    if (!out || !maskRef.current) return;
    if (out.width !== w || out.height !== h) {
      out.width = w;
      out.height = h;
    }
    const ctx = out.getContext('2d');
    const maskCanvas = workRef.current.mask;
    if (!ctx || !maskCanvas) return;

    const person = workRef.current.person ?? (workRef.current.person = document.createElement('canvas'));
    if (person.width !== w || person.height !== h) {
      person.width = w;
      person.height = h;
    }
    const pctx = person.getContext('2d');
    if (!pctx) return;
    pctx.clearRect(0, 0, w, h);
    pctx.globalCompositeOperation = 'source-over';
    pctx.drawImage(video, 0, 0, w, h);
    pctx.globalCompositeOperation = 'destination-in';
    pctx.imageSmoothingEnabled = true;
    pctx.imageSmoothingQuality = 'high';
    pctx.drawImage(maskCanvas, 0, 0, w, h);
    pctx.globalCompositeOperation = 'source-over';

    ctx.clearRect(0, 0, w, h);

    if (mode === 'green') {
      ctx.fillStyle = GREEN_SCREEN;
      ctx.fillRect(0, 0, w, h);
    } else if (mode === 'color') {
      ctx.fillStyle = bgColor;
      ctx.fillRect(0, 0, w, h);
    } else if (mode === 'blur') {
      const bg = workRef.current.bg ?? (workRef.current.bg = document.createElement('canvas'));
      if (bg.width !== w || bg.height !== h) {
        bg.width = w;
        bg.height = h;
      }
      const bctx = bg.getContext('2d');
      if (bctx) {
        bctx.clearRect(0, 0, w, h);
        const blur = Math.max(10, Math.round(w / 45));
        bctx.filter = `blur(${blur}px)`;
        bctx.drawImage(video, -blur, -blur, w + blur * 2, h + blur * 2);
        bctx.filter = 'none';
        ctx.drawImage(bg, 0, 0);
      }
    } else if (mode === 'image' && bgImage) {
      const bg = workRef.current.bg ?? (workRef.current.bg = document.createElement('canvas'));
      if (bg.width !== w || bg.height !== h) {
        bg.width = w;
        bg.height = h;
      }
      const bctx = bg.getContext('2d');
      if (bctx) {
        bctx.clearRect(0, 0, w, h);
        drawCover(bctx, bgImage, w, h);
        ctx.drawImage(bg, 0, 0);
      }
    }

    ctx.drawImage(person, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
  }, [bgColor, bgImage, mode]);

  const renderCurrentFrame = useCallback(() => {
    const video = videoRef.current;
    const segmenter = segmenterRef.current;
    if (!video || !segmenter || !video.videoWidth) return;
    const { w, h } = outSize(video);
    try {
      const result = segmenter.segmentForVideo(video, nextTimestamp());
      if (updateMask(result)) composite(video, w, h);
      result.close?.();
    } catch {
      // Preview is best-effort (e.g. video not ready yet).
    }
  }, [composite, nextTimestamp, outSize, updateMask]);

  const drawPreview = useCallback(() => {
    if (phase === 'processing' || runRef.current) return;
    renderCurrentFrame();
  }, [phase, renderCurrentFrame]);

  const previewLoop = useCallback(function loop() {
    const video = videoRef.current;
    if (!video || phase === 'processing' || runRef.current) {
      previewRafRef.current = 0;
      return;
    }
    if (video.paused || video.ended) {
      previewRafRef.current = 0;
      return;
    }
    if (video.currentTime !== lastVideoTimeRef.current) {
      lastVideoTimeRef.current = video.currentTime;
      renderCurrentFrame();
    }
    previewRafRef.current = requestAnimationFrame(loop);
  }, [phase, renderCurrentFrame]);

  const handlePreviewPlay = useCallback(() => {
    if (runRef.current) return;
    lastVideoTimeRef.current = -1;
    cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = requestAnimationFrame(previewLoop);
  }, [previewLoop]);

  const handlePreviewPause = useCallback(() => {
    cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = 0;
    drawPreview();
  }, [drawPreview]);

  useEffect(() => {
    if (phase === 'ready' || phase === 'done') {
      const id = setTimeout(drawPreview, 60);
      return () => clearTimeout(id);
    }
  }, [phase, mode, bgColor, bgImage, invert, maxDim, drawPreview]);

  const resetResult = useCallback(() => {
    if (resultUrlRef.current) {
      URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = null;
    }
    setResultUrl(null);
    setResultSize(0);
    setProgress(0);
    setMessage('');
  }, []);

  const handleFile = useCallback(async (f: File | undefined | null) => {
    if (!f) return;
    if (!f.type.startsWith('video/')) {
      setError('Please choose a video file (MP4, WebM, MOV…).');
      setPhase('error');
      return;
    }
    if (f.size > MAX_UPLOAD_BYTES) {
      setError('That video is too large. Please use a file under 300 MB.');
      setPhase('error');
      return;
    }

    cancelAnimationFrame(rafRef.current);
    cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = 0;
    if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    resetSegmenter();
    resetResult();
    setError('');
    setPhase('loading');
    setMessage('Loading video…');

    const url = URL.createObjectURL(f);
    objectUrlRef.current = url;
    setFile(f);
    setVideoUrl(url);
  }, [resetResult, resetSegmenter]);

  // Load metadata and the AI model after the video element has rendered.
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !videoUrl) return;
    let cancelled = false;

    const load = async () => {
      try {
        if (video.readyState < 1) {
          await new Promise<void>((resolve, reject) => {
            const ok = () => { cleanup(); resolve(); };
            const fail = () => { cleanup(); reject(new Error('Could not read this video.')); };
            const cleanup = () => {
              video.removeEventListener('loadedmetadata', ok);
              video.removeEventListener('error', fail);
            };
            video.addEventListener('loadedmetadata', ok);
            video.addEventListener('error', fail);
          });
        }
        if (cancelled) return;
        setMessage('Loading full-body AI model…');
        await ensureSegmenter();
        if (cancelled) return;
        setPhase('ready');
        setMessage('');
      } catch (e) {
        if (cancelled) return;
        setError(
          e instanceof Error && e.message === 'Could not read this video.'
            ? e.message
            : 'The AI model could not load. Make sure WebGL is enabled, then refresh the page and try again.',
        );
        setPhase('error');
      }
    };

    load();
    return () => { cancelled = true; };
  }, [videoUrl, ensureSegmenter]);

  const handleAudio = useCallback(async (video: HTMLVideoElement) => {
    const existing = audioGraphRef.current;
    if (existing) {
      try { await existing.ctx.resume(); } catch {}
      return existing.dest.stream;
    }
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    const source = ctx.createMediaElementSource(video);
    const dest = ctx.createMediaStreamDestination();
    const silent = ctx.createGain();
    silent.gain.value = 0;
    source.connect(dest);
    source.connect(silent);
    silent.connect(ctx.destination);
    audioGraphRef.current = { ctx, dest };
    try { await ctx.resume(); } catch {}
    return dest.stream;
  }, []);

  const stopRecording = useCallback((cancelled: boolean) => {
    const run = runRef.current;
    if (!run) return;
    run.cancelled = cancelled;
    if (run.recorder.state !== 'inactive') {
      try { run.recorder.stop(); } catch {}
    }
    try { run.stream.getVideoTracks().forEach((t) => t.stop()); } catch {}
    cancelAnimationFrame(rafRef.current);
    cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = 0;
    const video = videoRef.current;
    if (video) video.pause();
  }, []);

  const start = useCallback(async () => {
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!video || !canvas || !file) return;

    cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = 0;
    resetResult();
    setError('');
    setProgress(0);
    setPhase('processing');
    setMessage('Preparing full-body AI model…');

    resetSegmenter();
    let segmenter: import('@mediapipe/tasks-vision').ImageSegmenter;
    try {
      segmenter = await ensureSegmenter();
    } catch {
      setError('The AI model could not load. Refresh the page and try again.');
      setPhase('error');
      return;
    }

    const { w, h } = outSize(video);
    canvas.width = w;
    canvas.height = h;

    setMessage('Preparing background…');

    if (includeAudio) {
      try { await handleAudio(video); } catch { /* continue without audio */ }
    }

    video.pause();
    try {
      video.currentTime = 0;
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (done) return; done = true; video.removeEventListener('seeked', finish); resolve(); };
        video.addEventListener('seeked', finish);
        setTimeout(finish, 400);
      });
    } catch { /* ignore */ }
    resetMask();

    // Put a finished cutout on the canvas before recording starts, otherwise
    // the first recorded frames can contain the untouched video.
    try {
      const first = segmenter.segmentForVideo(video, nextTimestamp());
      updateMask(first);
      composite(video, w, h);
      first.close?.();
    } catch { /* the render loop retries */ }

    const stream = canvas.captureStream(30);
    if (includeAudio && audioGraphRef.current) {
      for (const track of audioGraphRef.current.dest.stream.getAudioTracks()) {
        stream.addTrack(track);
      }
    }

    const mime = pickMime();
    let recorder: MediaRecorder;
    try {
      recorder = mime
        ? new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate(w, h) })
        : new MediaRecorder(stream);
    } catch {
      setError('Your browser does not support video recording. Try Chrome or Edge.');
      setPhase('error');
      stream.getTracks().forEach((t) => t.stop());
      return;
    }

    const run: RunContext = {
      recorder,
      stream,
      chunks: [],
      cancelled: false,
      failed: false,
      mime: mime || 'video/webm',
      startedAt: 0,
    };
    runRef.current = run;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) run.chunks.push(ev.data);
    };
    recorder.onerror = () => {
      run.failed = true;
    };
    recorder.onstop = async () => {
      try { stream.getVideoTracks().forEach((t) => t.stop()); } catch {}
      if (run.cancelled || run.failed || run.chunks.length === 0) {
        if (runRef.current === run) runRef.current = null;
        setPhase(run.cancelled ? 'ready' : 'error');
        if (!run.cancelled) setError('Recording failed. Please try again.');
        setMessage('');
        return;
      }

      const type = run.mime.split(';')[0] || 'video/webm';
      let blob = new Blob(run.chunks, { type });

      // MediaRecorder omits duration metadata, which makes the downloaded
      // WebM show up as 0:00 or unseekable in many players. Patch it in.
      if (type === 'video/webm') {
        setMessage('Finalizing video…');
        const durationMs = Number.isFinite(video.duration) && video.duration > 0
          ? video.duration * 1000
          : Math.max(0, Date.now() - run.startedAt);
        try {
          blob = await fixWebmDuration(blob, durationMs, { logger: false });
        } catch { /* keep the original recording if patching fails */ }
      }

      if (runRef.current !== run) return;
      runRef.current = null;

      const url = URL.createObjectURL(blob);
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
      resultUrlRef.current = url;
      setResultUrl(url);
      setResultSize(blob.size);
      setResultExt(type.includes('mp4') ? 'mp4' : 'webm');
      setPhase('done');
      setProgress(100);
      setMessage('');
    };

    recorder.start(1000);
    run.startedAt = Date.now();

    try {
      await video.play();
    } catch {
      video.muted = true;
      try {
        await video.play();
      } catch {
        recorder.stop();
        setError('The browser blocked video playback. Click the button again to start.');
        setPhase('ready');
        return;
      }
    }

    setMessage('Removing background — this runs in real time…');
    lastUiRef.current = 0;
    lastVideoTimeRef.current = -1;
    lastInferenceAtRef.current = 0;

    const loop = () => {
      const current = runRef.current;
      if (!current || current !== run || current.cancelled) return;
      if (video.ended) {
        stopRecording(false);
        return;
      }

      const now = performance.now();
      const videoTime = video.currentTime;

      // Inference only when a new decoded frame exists. Rendering still runs
      // every animation frame, so a slower GPU/CPU makes the mask update less
      // often instead of freezing the whole preview.
      if (videoTime !== lastVideoTimeRef.current && now - lastInferenceAtRef.current >= 16) {
        lastVideoTimeRef.current = videoTime;
        lastInferenceAtRef.current = now;
        try {
          const result = segmenter.segmentForVideo(video, nextTimestamp());
          updateMask(result);
          result.close?.();
        } catch {
          run.failed = true;
          stopRecording(false);
          return;
        }
      }

      composite(video, w, h);

      if (now - lastUiRef.current > 250) {
        lastUiRef.current = now;
        const d = video.duration || 1;
        setProgress(Math.min(99, Math.round((video.currentTime / d) * 100)));
      }
      rafRef.current = requestAnimationFrame(loop);
    };

    rafRef.current = requestAnimationFrame(loop);
  }, [composite, ensureSegmenter, file, handleAudio, includeAudio, nextTimestamp, outSize, resetMask, resetResult, resetSegmenter, stopRecording, updateMask]);

  const handleCancel = useCallback(() => {
    stopRecording(true);
    setPhase('ready');
    setMessage('');
    setProgress(0);
  }, [stopRecording]);

  const clearAll = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    cancelAnimationFrame(previewRafRef.current);
    previewRafRef.current = 0;
    stopRecording(true);
    if (objectUrlRef.current) {
      URL.revokeObjectURL(objectUrlRef.current);
      objectUrlRef.current = null;
    }
    resetResult();
    resetSegmenter();
    const video = videoRef.current;
    if (video) {
      video.pause();
      video.removeAttribute('src');
      video.load();
    }
    setFile(null);
    setVideoUrl(null);
    setPhase('idle');
    setError('');
    setMessage('');
  }, [resetResult, resetSegmenter, stopRecording]);

  const onBgImage = useCallback((f: File | undefined | null) => {
    if (!f || !f.type.startsWith('image/')) return;
    if (bgImageUrlRef.current) URL.revokeObjectURL(bgImageUrlRef.current);
    const url = URL.createObjectURL(f);
    bgImageUrlRef.current = url;
    const img = new Image();
    img.onload = () => {
      setBgImage(img);
      setMode('image');
    };
    img.src = url;
  }, []);

  const busy = phase === 'processing' || phase === 'loading';

  return (
    <section id="background-remover" className="max-w-5xl mx-auto px-4 sm:px-6 pb-14">
      <div className="rounded-3xl bg-white/[0.04] border border-white/10 p-5 sm:p-7 shadow-2xl shadow-violet-900/20 backdrop-blur">
        <div className="flex flex-wrap items-start justify-between gap-3 mb-5">
          <div>
            <h2 className="text-xl sm:text-2xl font-bold">Video Background Remover</h2>
            <p className="text-sm text-slate-400 mt-1">
              Removes the background from a person on video and replaces it with a green screen, color, blur, or your own image. Runs locally in your browser — your file is never uploaded.
            </p>
          </div>
          <span className="text-[11px] px-2.5 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-300">
            No upload · Private
          </span>
        </div>

        {!file && (
          <label
            className="flex flex-col items-center justify-center gap-3 rounded-2xl border-2 border-dashed border-white/15 bg-slate-900/40 px-6 py-14 text-center cursor-pointer hover:border-violet-500/50 hover:bg-slate-900/60 transition"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => { e.preventDefault(); handleFile(e.dataTransfer.files?.[0]); }}
          >
            <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-violet-500 to-blue-500 flex items-center justify-center shadow-lg shadow-violet-500/30">
              <svg className="w-7 h-7 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 16.5V6.75A2.25 2.25 0 015.25 4.5h13.5A2.25 2.25 0 0121 6.75v9.75M3 16.5l4.5-4.5 3 3L15 10.5l6 6M3 16.5V18a2.25 2.25 0 002.25 2.25h13.5A2.25 2.25 0 0021 18v-1.5" />
              </svg>
            </div>
            <div>
              <div className="font-semibold">Drop a video here or click to choose</div>
              <div className="text-xs text-slate-500 mt-1">MP4, WebM, MOV · up to 300 MB · best with one person in frame</div>
            </div>
            <input
              type="file"
              accept="video/*"
              className="hidden"
              onChange={(e) => handleFile(e.target.files?.[0])}
            />
          </label>
        )}

        {file && (
          <div className="space-y-5">
            <div className="grid md:grid-cols-2 gap-4">
              <div>
                <div className="text-xs text-slate-400 mb-2">Original</div>
                <video
                  ref={videoRef}
                  src={videoUrl ?? undefined}
                  controls
                  playsInline
                  onLoadedData={drawPreview}
                  onPlay={handlePreviewPlay}
                  onSeeking={() => resetMask()}
                  onSeeked={drawPreview}
                  onPause={handlePreviewPause}
                  onEnded={handlePreviewPause}
                  className="w-full rounded-2xl border border-white/10 bg-black aspect-video object-contain"
                />
              </div>
              <div>
                <div className="text-xs text-slate-400 mb-2 flex items-center justify-between">
                  <span>Preview</span>
                  <span className="text-slate-600">{phase === 'loading' ? 'loading model…' : mode}</span>
                </div>
                <div
                  className="w-full rounded-2xl border border-white/10 aspect-video overflow-hidden flex items-center justify-center"
                  style={{
                    backgroundImage:
                      'conic-gradient(#1f2937 25%, #0b1120 0 50%, #1f2937 0 75%, #0b1120 0)',
                    backgroundSize: '20px 20px',
                  }}
                >
                  <canvas ref={canvasRef} className="w-full h-full object-contain" />
                </div>
              </div>
            </div>

            <div>
              <div className="text-xs text-slate-400 mb-2">Background</div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {BG_MODES.map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    disabled={busy}
                    onClick={() => setMode(m.id)}
                    className={`rounded-xl border px-3 py-2.5 text-left transition disabled:opacity-50 ${
                      mode === m.id
                        ? 'border-violet-500 bg-violet-500/15 text-violet-100'
                        : 'border-white/10 bg-white/5 text-slate-300 hover:bg-white/10'
                    }`}
                  >
                    <div className="text-sm font-medium">{m.label}</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">{m.hint}</div>
                  </button>
                ))}
              </div>
            </div>

            <div className="grid sm:grid-cols-2 gap-4">
              {mode === 'color' && (
                <label className="flex items-center gap-3 text-sm text-slate-300">
                  <span>Color</span>
                  <input
                    type="color"
                    value={bgColor}
                    disabled={busy}
                    onChange={(e) => setBgColor(e.target.value)}
                    className="h-9 w-14 rounded-lg bg-transparent border border-white/10"
                  />
                </label>
              )}
              {mode === 'image' && (
                <label className="flex items-center gap-3 text-sm text-slate-300 cursor-pointer">
                  <span className="px-3 py-2 rounded-lg bg-white/5 border border-white/10 hover:bg-white/10 transition">
                    Choose image
                  </span>
                  <span className="text-xs text-slate-500 truncate">
                    {bgImage ? 'Image loaded' : 'PNG / JPG'}
                  </span>
                  <input
                    type="file"
                    accept="image/*"
                    className="hidden"
                    disabled={busy}
                    onChange={(e) => onBgImage(e.target.files?.[0])}
                  />
                </label>
              )}
              <label className="flex items-center gap-2 text-sm text-slate-300">
                <span>Output size</span>
                <select
                  value={maxDim}
                  disabled={busy}
                  onChange={(e) => setMaxDim(Number(e.target.value))}
                  className="bg-slate-900/70 border border-white/10 rounded-lg px-3 py-2 text-sm outline-none"
                >
                  <option value={540}>540p (fast)</option>
                  <option value={720}>720p (recommended)</option>
                  <option value={1080}>1080p (slower)</option>
                </select>
              </label>
            </div>

            <div className="flex flex-wrap items-center gap-5 text-sm text-slate-300">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={includeAudio}
                  disabled={busy}
                  onChange={(e) => setIncludeAudio(e.target.checked)}
                  className="accent-violet-500"
                />
                Keep audio
              </label>
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={invert}
                  disabled={busy}
                  onChange={(e) => setInvert(e.target.checked)}
                  className="accent-violet-500"
                />
                Invert selection
              </label>
              <span className="text-xs text-slate-500">Processing takes about as long as the video.</span>
            </div>

            {phase === 'loading' && (
              <div className="flex items-center gap-3 text-sm text-slate-400">
                <div className="w-4 h-4 border-2 border-violet-500 border-t-transparent rounded-full animate-spin" />
                {message || 'Loading AI model…'}
              </div>
            )}

            {phase === 'processing' && (
              <div className="space-y-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-slate-300">{message || 'Removing background…'}</span>
                  <span className="text-violet-300 font-semibold">{progress}%</span>
                </div>
                <div className="h-3 rounded-full bg-slate-800 overflow-hidden border border-white/5">
                  <div
                    className="h-full bg-gradient-to-r from-violet-500 to-blue-500 transition-all duration-200 rounded-full"
                    style={{ width: `${progress}%` }}
                  />
                </div>
                <p className="text-xs text-slate-500">Keep this tab open. The output is recorded in real time.</p>
              </div>
            )}

            {error && (
              <div className="rounded-2xl bg-rose-500/10 border border-rose-500/30 p-4 text-sm text-rose-200">
                {error}
              </div>
            )}

            {phase === 'done' && resultUrl && (
              <div className="rounded-2xl bg-emerald-500/10 border border-emerald-500/30 p-5 space-y-3">
                <div className="text-emerald-300 font-semibold">✓ Background removed</div>
                <video src={resultUrl} controls className="w-full rounded-xl border border-white/10 bg-black" />
                <div className="flex flex-wrap items-center gap-3">
                  <a
                    href={resultUrl}
                    download={`background-removed.${resultExt}`}
                    className="px-5 py-2.5 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-500/40 text-emerald-200 text-sm font-medium transition"
                  >
                    Download {resultExt.toUpperCase()}
                  </a>
                  <span className="text-xs text-slate-400">
                    {resultSize ? `${(resultSize / 1024 / 1024).toFixed(1)} MB` : ''}
                    {mode === 'green' ? ' · key out the green in your editor' : ''}
                  </span>
                </div>
              </div>
            )}

            <div className="flex flex-wrap gap-3">
              {phase !== 'processing' && (
                <button
                  type="button"
                  onClick={start}
                  disabled={busy || !videoUrl}
                  className="px-7 py-3.5 rounded-2xl bg-gradient-to-r from-violet-600 to-blue-600 hover:from-violet-500 hover:to-blue-500 text-white font-semibold shadow-lg shadow-violet-600/30 disabled:opacity-50 disabled:cursor-not-allowed transition"
                >
                  {phase === 'done' ? 'Process again' : 'Remove background'}
                </button>
              )}
              {phase === 'processing' && (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="px-6 py-3.5 rounded-2xl bg-white/5 hover:bg-white/10 border border-white/10 font-medium transition"
                >
                  Cancel
                </button>
              )}
              <button
                type="button"
                onClick={clearAll}
                disabled={phase === 'processing'}
                className="px-5 py-3.5 rounded-2xl bg-white/5 hover:bg-white/10 border border-white/10 text-slate-300 text-sm font-medium transition disabled:opacity-50"
              >
                Choose another video
              </button>
            </div>

            <p className="text-xs text-slate-500">
              Uses a full-body model that keeps the person's hair, face, torso, clothes and accessories. Works best with
              one clearly visible person; it cannot remove arbitrary objects. Web video recording does not preserve a
              real alpha channel, so the green-screen option is designed for chroma-keying in an editor. Only process
              videos you own or have permission to edit.
            </p>
          </div>
        )}
      </div>
    </section>
  );
}
