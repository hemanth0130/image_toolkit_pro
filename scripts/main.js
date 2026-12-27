'use strict';
(() => {
  const { formatBytes, safeName, uniqueName, fitDimensions, fitToSize, buildPdfParts, buildPdf, buildZip } = window.Core;
  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => document.querySelectorAll(selector);

  const HISTORY_KEY = 'imageToolkitHistory';
  const HISTORY_LIMIT = 30;
  const AUTO_PREVIEW_LIMIT = 10; // Skip background full-PDF pre-calculation for large batches
  const TABS = ['pdf', 'compress', 'history'];
  const THEMES = ['auto', 'light', 'dark', 'amoled'];
  const THEME_ICONS = { auto: '🌓', light: '☀️', dark: '🌙', amoled: '⚫' };
  const EXTENSIONS = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

  let tab = 'pdf';
  let pages = []; // PDF tool
  let jobs = []; // compressor
  let pdfBuilding = false;
  let pdfExportRun = 0;

  // ---------- DOM and file helpers ----------
  function el(tag, props = {}, ...children) {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  }

  function iconButton(text, label, onclick, disabled = false) {
    const button = el('button', { type: 'button', textContent: text, title: label, disabled, onclick });
    button.setAttribute('aria-label', label);
    return button;
  }

  let toastTimer;
  function toast(message, isError = false) {
    const node = $('#toast');
    node.textContent = message;
    node.className = isError ? 'show error' : 'show';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove('show'), 3500);
  }

  function save(blob, name) {
    const url = URL.createObjectURL(blob);
    const link = el('a', { href: url, download: name });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }

  // Frees GPU/canvas backing memory immediately on iOS Safari.
  function releaseCanvas(canvas) {
    if (!canvas) return;
    canvas.width = 0;
    canvas.height = 0;
  }

  // Yields control so Safari can paint progress updates and run garbage collection.
  const yieldToUI = () => new Promise((resolve) => setTimeout(resolve, 0));

  // ---------- Image processing ----------
  async function decode(file) {
    try {
      return await createImageBitmap(file); // applies camera (EXIF) rotation
    } catch {
      const url = URL.createObjectURL(file);
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        return image;
      } catch {
        throw new Error(`Can't read ${file.name}`);
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  }

  const sizeOf = (source) => [source.naturalWidth || source.width, source.naturalHeight || source.height];

  function draw(source, { rotation = 0, maxSide = 0, scale = 1, gray = false, background = '' }) {
    const [w, h] = fitDimensions(...sizeOf(source), maxSide, scale);
    const sideways = rotation % 180 !== 0;
    const canvas = el('canvas', { width: sideways ? h : w, height: sideways ? w : h });
    const context = canvas.getContext('2d');
    if (background) {
      context.fillStyle = background; // transparent areas would otherwise turn black in JPG
      context.fillRect(0, 0, canvas.width, canvas.height);
    }
    context.imageSmoothingQuality = 'high';
    context.translate(canvas.width / 2, canvas.height / 2);
    context.rotate((rotation * Math.PI) / 180);
    context.drawImage(source, -w / 2, -h / 2, w, h);
    if (gray) {
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      const d = image.data;
      for (let i = 0; i < d.length; i += 4) d[i] = d[i + 1] = d[i + 2] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      context.putImageData(image, 0, 0);
    }
    return canvas;
  }

  const toBlob = (canvas, type, quality) => new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not process this image'))), type, quality);
  });

  // ---------- Lazy lightweight thumbnails for PDF list ----------
  const thumbQueue = [];
  let thumbWorking = false;

  async function makeThumbnail(file) {
    let source = null;
    let canvas = null;
    try {
      source = await decode(file);
      canvas = draw(source, { maxSide: 128, background: '#fff' });
      const blob = await toBlob(canvas, 'image/jpeg', 0.65);
      return URL.createObjectURL(blob);
    } catch {
      return URL.createObjectURL(file);
    } finally {
      releaseCanvas(canvas);
      source?.close?.();
    }
  }

  async function drainThumbQueue() {
    if (thumbWorking || pdfBuilding) return;
    thumbWorking = true;
    try {
      while (thumbQueue.length && !pdfBuilding) {
        const page = thumbQueue.shift();
        if (!page || page.thumbUrl || !pages.includes(page)) continue;
        const url = await makeThumbnail(page.file);
        if (!pages.includes(page)) {
          URL.revokeObjectURL(url);
          continue;
        }
        page.thumbUrl = url;
        if (page.thumbEl) page.thumbEl.src = url;
        await yieldToUI();
      }
    } finally {
      thumbWorking = false;
    }
  }

  function enqueueThumb(page) {
    if (page.thumbUrl || page.thumbQueued) return;
    page.thumbQueued = true;
    thumbQueue.push(page);
    drainThumbQueue();
  }

  const thumbObserver = 'IntersectionObserver' in window
    ? new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const img = entry.target;
          thumbObserver.unobserve(img);
          if (img._page) enqueueThumb(img._page);
        }
      }, { rootMargin: '250px' })
    : null;

  function addFiles(list) {
    const files = [...list].filter((f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|gif|bmp|heic|avif)$/i.test(f.name));
    if (!files.length) return toast('Please choose image files', true);
    if (tab === 'compress') {
      jobs.push(...files.map((file) => ({ file, url: URL.createObjectURL(file), result: null, error: '' })));
      renderJobs();
      processJobs();
    } else {
      showTab('pdf');
      pages.push(...files.map((file) => ({
        file,
        thumbUrl: '',
        thumbEl: null,
        thumbQueued: false,
        rotation: 0,
        key: '',
        encoded: null,
      })));
      if (pages.length > AUTO_PREVIEW_LIMIT) {
        pages.forEach((p) => { p.key = ''; p.encoded = null; });
      }
      renderPages();
    }
  }

  // ---------- Images to PDF ----------
  const pdfOptions = () => ({
    size: $('#pdf-page').value,
    orientation: $('#pdf-orient').value,
    margin: $('#pdf-margin').value,
    quality: $('#pdf-quality').value / 100,
    gray: $('#pdf-gray').checked,
  });

  // Keeps large batches crisp while staying comfortably inside mobile RAM limits.
  function pdfMaxSide(count, size) {
    if (count >= 60) return 1600;
    if (count >= 20) return 2000;
    return size === 'fit' ? 0 : 2400;
  }

  async function encodeSinglePage(page, { quality, gray, maxSide }) {
    const source = await decode(page.file);
    let canvas = null;
    try {
      canvas = draw(source, { rotation: page.rotation, maxSide, gray, background: '#fff' });
      const width = canvas.width;
      const height = canvas.height;
      const blob = await toBlob(canvas, 'image/jpeg', quality);
      return { jpeg: blob, width, height };
    } finally {
      releaseCanvas(canvas);
      source.close?.();
    }
  }

  // Uses per-page cache only for small PDFs; streams without caching for large batches.
  function encodePage(page, options, useCache) {
    if (!useCache) return encodeSinglePage(page, options);
    const key = `${page.rotation}|${options.quality}|${options.gray}|${options.maxSide}`;
    if (page.key !== key) {
      page.key = key;
      page.encoded = encodeSinglePage(page, options);
      page.encoded.catch(() => { page.key = ''; page.encoded = null; });
    }
    return page.encoded;
  }

  async function createPdfBlob(snapshot, options, onProgress, runId) {
    const count = snapshot.length;
    const maxSide = pdfMaxSide(count, options.size);
    const encodeOpts = { quality: options.quality, gray: options.gray, maxSide };
    const useCache = count <= AUTO_PREVIEW_LIMIT;
    const images = [];

    for (let i = 0; i < count; i++) {
      if (runId !== undefined && runId !== pdfExportRun) {
        throw new DOMException('Cancelled', 'AbortError');
      }
      if (onProgress) onProgress(i + 1, count);
      const encoded = await encodePage(snapshot[i], encodeOpts, useCache);
      images.push(encoded);
      await yieldToUI();
    }

    if (buildPdfParts) {
      return new Blob(buildPdfParts(images, options), { type: 'application/pdf' });
    }
    // Fallback if an older core.js is loaded
    const rawImages = [];
    for (const img of images) {
      rawImages.push({ jpeg: new Uint8Array(await img.jpeg.arrayBuffer()), width: img.width, height: img.height });
    }
    return new Blob([buildPdf(rawImages, options)], { type: 'application/pdf' });
  }

  let sizeRun = 0;
  async function updatePdfSize() {
    const run = ++sizeRun;
    if (!pages.length || pdfBuilding) return;

    if (pages.length > AUTO_PREVIEW_LIMIT) {
      const rawTotal = pages.reduce((sum, p) => sum + p.file.size, 0);
      $('#pdf-size').textContent = `${pages.length} pages ready (${formatBytes(rawTotal)} photos) · Tap Download PDF to build`;
      return;
    }

    $('#pdf-size').textContent = 'Calculating size…';
    let text;
    try {
      const blob = await createPdfBlob([...pages], pdfOptions());
      text = `PDF size: ${formatBytes(blob.size)} · ${pages.length} page${pages.length > 1 ? 's' : ''}`;
    } catch (error) {
      text = error.message;
    }
    if (run === sizeRun && !pdfBuilding) $('#pdf-size').textContent = text;
  }

  function movePage(index, step) {
    [pages[index], pages[index + step]] = [pages[index + step], pages[index]];
    renderPages();
  }

  function renderPages() {
    thumbObserver?.disconnect();
    $('#pdf-editor').hidden = !pages.length;
    $('#pdf-list').replaceChildren(...pages.map((page, i) => {
      const thumb = el('img', { alt: '', loading: 'lazy', decoding: 'async' });
      thumb.style.transform = `rotate(${page.rotation}deg)`;
      thumb._page = page;
      page.thumbEl = thumb;
      if (page.thumbUrl) {
        thumb.src = page.thumbUrl;
      } else if (thumbObserver) {
        thumbObserver.observe(thumb);
      } else {
        enqueueThumb(page);
      }
      return el('li', { className: 'item' },
        thumb,
        el('div', { className: 'info' },
          el('p', { textContent: `${i + 1}. ${page.file.name}` }),
          el('p', { className: 'meta', textContent: formatBytes(page.file.size) })),
        el('div', { className: 'tools' },
          iconButton('↑', 'Move up', () => movePage(i, -1), i === 0),
          iconButton('↓', 'Move down', () => movePage(i, 1), i === pages.length - 1),
          iconButton('↻', 'Rotate', () => {
            page.rotation = (page.rotation + 90) % 360;
            page.key = '';
            page.encoded = null;
            renderPages();
          }),
          iconButton('✕', 'Remove', () => {
            if (page.thumbUrl) URL.revokeObjectURL(page.thumbUrl);
            pages.splice(i, 1);
            renderPages();
          })));
    }));
    updatePdfSize();
  }

  async function exportPdf(share) {
    if (!pages.length || pdfBuilding) return;
    const run = ++pdfExportRun;
    pdfBuilding = true;
    const downloadBtn = $('#pdf-download');
    const shareBtn = $('#pdf-share');
    const origDownload = downloadBtn.textContent;
    const origShare = shareBtn.textContent;
    downloadBtn.disabled = true;
    shareBtn.disabled = true;

    try {
      const snapshot = [...pages];
      const count = snapshot.length;
      const options = pdfOptions();
      const name = `${safeName($('#pdf-name').value, 'ImageToolkit_PDF')}.pdf`;
      const activeBtn = share ? shareBtn : downloadBtn;

      const blob = await createPdfBlob(snapshot, options, (done, total) => {
        const pct = Math.round((done / total) * 100);
        const msg = `Building PDF… ${done} / ${total} (${pct}%)`;
        $('#pdf-size').textContent = msg;
        activeBtn.textContent = msg;
      }, run);

      $('#pdf-size').textContent = `PDF size: ${formatBytes(blob.size)} · ${count} page${count > 1 ? 's' : ''}`;
      const details = `${count} image(s) · ${options.gray ? 'Grayscale' : 'Color'} · quality ${Math.round(options.quality * 100)}% · ${formatBytes(blob.size)}`;

      if (share) {
        try {
          await navigator.share({ files: [new File([blob], name, { type: blob.type })], title: name });
          addHistory('PDF', name, details);
          toast('PDF shared');
        } catch (shareErr) {
          if (shareErr.name === 'AbortError') throw shareErr;
          save(blob, name);
          addHistory('PDF', name, details);
          toast('Share unavailable after long build — PDF downloaded instead');
        }
      } else {
        save(blob, name);
        addHistory('PDF', name, details);
        toast('PDF downloaded');
      }
    } catch (error) {
      if (error.name !== 'AbortError') toast(error.message || 'Could not create PDF', true);
    } finally {
      pdfBuilding = false;
      downloadBtn.textContent = origDownload;
      shareBtn.textContent = origShare;
      downloadBtn.disabled = false;
      shareBtn.disabled = false;
      drainThumbQueue();
    }
  }

  // ---------- Compressor ----------
  function compressOptions() {
    const type = $('#cmp-format').value;
    const kb = Number($('#cmp-target').value);
    return {
      type,
      maxSide: Number($('#cmp-side').value),
      quality: $('#cmp-quality').value / 100,
      targetBytes: type !== 'image/png' && kb > 0 ? kb * 1024 : 0,
    };
  }

  async function compress(file, options) {
    const { type, maxSide, quality, targetBytes } = options;
    const source = await decode(file);
    let cache = {};
    try {
      const background = type === 'image/jpeg' ? '#fff' : '';
      const encode = (q, scale = 1) => {
        if (cache.scale !== scale) {
          releaseCanvas(cache.canvas);
          cache = { scale, canvas: draw(source, { maxSide, scale, background }) };
        }
        return toBlob(cache.canvas, type, q);
      };
      let blob;
      let met = true;
      if (targetBytes) ({ blob, met } = await fitToSize(encode, targetBytes));
      else blob = await encode(quality);
      if (blob.type !== type) throw new Error('This browser cannot save that format. Choose JPG.');

      const [sw, sh] = sizeOf(source);
      const [w, h] = fitDimensions(sw, sh, maxSide);
      // Keep the original when re-encoding would only make it bigger.
      const kept = file.type === type && w === sw && h === sh && blob.size >= file.size && (!targetBytes || file.size <= targetBytes);
      const base = safeName(file.name.replace(/\.[^.]+$/, ''), 'image');
      return kept
        ? { blob: file, met: true, kept, name: file.name }
        : { blob, met, kept, name: `${base}-compressed.${EXTENSIONS[type]}` };
    } finally {
      releaseCanvas(cache.canvas);
      source.close?.();
    }
  }

  let jobRun = 0;
  async function processJobs() {
    const run = ++jobRun;
    const options = compressOptions();
    for (const job of jobs) {
      if (job.result || job.error) continue;
      let result = null;
      let error = '';
      try {
        result = await compress(job.file, options);
      } catch (e) {
        error = e.message || 'Could not process this image';
      }
      if (run !== jobRun) return; // settings changed meanwhile
      if (result) result.url = URL.createObjectURL(result.blob);
      Object.assign(job, { result, error });
      renderJobs();
      await yieldToUI();
    }
  }

  function dropResult(job) {
    if (job.result) URL.revokeObjectURL(job.result.url);
    job.result = null;
    job.error = '';
  }

  function redoJobs() {
    jobs.forEach(dropResult);
    renderJobs();
    processJobs();
  }

  function removeJob(job) {
    dropResult(job);
    URL.revokeObjectURL(job.url);
    jobs = jobs.filter((j) => j !== job);
    renderJobs();
    processJobs();
  }

  function renderJobs() {
    $('#cmp-actions').hidden = !jobs.length;
    $('#cmp-zip').disabled = !jobs.some((j) => j.result) || jobs.some((j) => !j.result && !j.error);
    $('#cmp-list').replaceChildren(...jobs.map((job) => {
      const { result } = job;
      const meta = el('p', { className: 'meta' });
      if (job.error) {
        meta.append(el('span', { className: 'bad', textContent: job.error }));
      } else if (!result) {
        meta.textContent = `${formatBytes(job.file.size)} · working…`;
      } else {
        const change = Math.round((1 - result.blob.size / job.file.size) * 100);
        const label = result.kept ? 'already optimal' : `${change < 0 ? '+' : '−'}${Math.abs(change)}%`;
        meta.append(
          `${formatBytes(job.file.size)} → ${formatBytes(result.blob.size)} `,
          el('span', { className: change < 0 ? 'bad' : 'good', textContent: `(${label})` }),
          result.met ? '' : ' · could not reach target',
        );
      }
      const thumb = el('img', { src: job.url, alt: '', loading: 'lazy', decoding: 'async' });
      thumb.onerror = () => thumb.removeAttribute('src');
      return el('li', { className: 'item' },
        thumb,
        el('div', { className: 'info' }, el('p', { textContent: job.file.name }), meta),
        el('div', { className: 'tools' },
          iconButton('⇆', 'Compare before and after', () => compare(job), !result),
          iconButton('⤓', 'Download', () => { save(result.blob, result.name); logCompression([job]); }, !result),
          iconButton('✕', 'Remove', () => removeJob(job))));
    }));
  }

  function logCompression(list) {
    const before = list.reduce((sum, j) => sum + j.file.size, 0);
    const after = list.reduce((sum, j) => sum + j.result.blob.size, 0);
    const title = list.length > 1 ? `${list.length} images` : list[0].result.name;
    addHistory('COMPRESS', title, `${formatBytes(before)} → ${formatBytes(after)}`, Math.max(0, before - after));
  }

  async function downloadZip() {
    const done = jobs.filter((j) => j.result);
    const used = new Set();
    const files = [];
    for (const { result } of done) {
      files.push({ name: uniqueName(result.name, used), data: new Uint8Array(await result.blob.arrayBuffer()) });
    }
    save(new Blob([buildZip(files)], { type: 'application/zip' }), 'ImageToolkit_compressed.zip');
    logCompression(done);
  }

  const setCompare = (percent) => { $('#compare-before').style.clipPath = `inset(0 ${100 - percent}% 0 0)`; };

  function compare(job) {
    $('#compare-before').src = job.url;
    $('#compare-after').src = job.result.url;
    $('#compare-range').value = 50;
    setCompare(50);
    $('#compare').showModal();
  }

  // ---------- History ----------
  function readHistory() {
    try {
      const items = JSON.parse(localStorage.getItem(HISTORY_KEY));
      return Array.isArray(items) ? items.filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  function addHistory(actionType, filename, details, saved = 0) {
    const item = { timestamp: Date.now(), actionType, filename, details, saved };
    try {
      localStorage.setItem(HISTORY_KEY, JSON.stringify([item, ...readHistory()].slice(0, HISTORY_LIMIT)));
    } catch { /* storage full or blocked: history is optional */ }
  }

  function renderHistory() {
    const items = readHistory();
    $('#stat-count').textContent = items.length;
    $('#stat-saved').textContent = formatBytes(items.reduce((sum, i) => sum + (Number(i.saved) || 0), 0));
    $('#history-empty').hidden = items.length > 0;
    $('#history-clear').disabled = !items.length;
    // textContent (not innerHTML), so file names can never inject markup
    $('#history-list').replaceChildren(...items.map((item) => el('li', { className: 'item' },
      el('div', { className: 'info' },
        el('p', { textContent: `${item.actionType === 'PDF' ? '📄' : '🗜️'} ${item.filename}` }),
        el('p', { className: 'meta', textContent: item.details }),
        el('p', { className: 'meta', textContent: new Date(item.timestamp).toLocaleString() })))));
  }

  // ---------- Theme and navigation ----------
  function applyTheme(theme) {
    const next = THEMES.includes(theme) ? theme : 'auto';
    document.documentElement.dataset.theme = next;
    const toggle = $('#theme-toggle');
    toggle.textContent = THEME_ICONS[next];
    toggle.title = `Theme: ${next}`;
    toggle.setAttribute('aria-label', `Theme: ${next}. Change theme`);
    $('meta[name="theme-color"]').content = getComputedStyle(document.body).backgroundColor;
    try { localStorage.setItem('theme', next); } catch { /* storage blocked */ }
  }

  function showTab(name) {
    tab = TABS.includes(name) ? name : 'pdf';
    TABS.forEach((t) => { $(`#view-${t}`).hidden = t !== tab; });
    $$('.tabs button').forEach((b) => {
      if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    window.history.replaceState(null, '', `#${tab}`);
    if (tab === 'history') renderHistory();
  }

  function syncCompressControls() {
    const target = $('#cmp-target').value;
    $('#cmp-lossy').hidden = $('#cmp-format').value === 'image/png';
    $('#cmp-quality').disabled = Number(target) > 0;
    $('#cmp-quality-out').textContent = `${$('#cmp-quality').value}%`;
    $$('.chips button').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.kb === target)));
  }

  // ---------- Events ----------
  $$('.tabs button').forEach((b) => { b.onclick = () => showTab(b.dataset.tab); });
  $('#theme-toggle').onclick = () => {
    applyTheme(THEMES[(THEMES.indexOf(document.documentElement.dataset.theme) + 1) % THEMES.length]);
  };

  ['#pdf-input', '#cmp-input'].forEach((id) => {
    $(id).onchange = (e) => {
      addFiles(e.target.files);
      e.target.value = '';
    };
  });
  window.addEventListener('paste', (e) => { if (e.clipboardData?.files.length) addFiles(e.clipboardData.files); });
  window.addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('dragging'); });
  window.addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('dragging'); });
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    document.body.classList.remove('dragging');
    if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
  });

  $('#pdf-quality').oninput = (e) => { $('#pdf-quality-out').textContent = `${e.target.value}%`; };
  ['#pdf-page', '#pdf-orient', '#pdf-margin', '#pdf-quality', '#pdf-gray'].forEach((id) => {
    $(id).onchange = () => {
      $('#pdf-orient').disabled = $('#pdf-page').value === 'fit';
      updatePdfSize();
    };
  });
  $('#pdf-download').onclick = () => exportPdf(false);
  $('#pdf-share').onclick = () => exportPdf(true);
  $('#pdf-share').hidden = !navigator.canShare?.({ files: [new File([''], 'a.pdf', { type: 'application/pdf' })] });
  $('#pdf-clear').onclick = () => {
    pdfExportRun++;
    sizeRun++;
    thumbQueue.length = 0;
    pages.forEach((p) => { if (p.thumbUrl) URL.revokeObjectURL(p.thumbUrl); });
    pages = [];
    renderPages();
  };

  $('#cmp-quality').oninput = (e) => { $('#cmp-quality-out').textContent = `${e.target.value}%`; };
  ['#cmp-format', '#cmp-side', '#cmp-quality', '#cmp-target'].forEach((id) => {
    $(id).onchange = () => { syncCompressControls(); redoJobs(); };
  });
  $$('.chips button').forEach((b) => {
    b.onclick = () => {
      $('#cmp-target').value = b.dataset.kb;
      syncCompressControls();
      redoJobs();
    };
  });
  $('#cmp-zip').onclick = () => downloadZip().catch((e) => toast(e.message, true));
  $('#cmp-clear').onclick = () => {
    jobRun++;
    jobs.forEach((job) => { dropResult(job); URL.revokeObjectURL(job.url); });
    jobs = [];
    renderJobs();
  };
  $('#compare-range').oninput = (e) => setCompare(Number(e.target.value));

  $('#history-clear').onclick = () => {
    if (!window.confirm('Clear all activity history?')) return;
    try { localStorage.removeItem(HISTORY_KEY); } catch { /* storage blocked */ }
    renderHistory();
    toast('History cleared');
  };

  // ---------- Start ----------
  if (!document.createElement('canvas').toDataURL('image/webp').startsWith('data:image/webp')) {
    $('#cmp-format option[value="image/webp"]').disabled = true;
  }
  applyTheme(document.documentElement.dataset.theme);
  showTab(window.location.hash.slice(1));
  syncCompressControls();
  if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();
