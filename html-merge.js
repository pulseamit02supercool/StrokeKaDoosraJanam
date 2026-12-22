/* ──────────────────────────────────────
   Stroke — HTML mail merge page
   ────────────────────────────────────── */

document.addEventListener('DOMContentLoaded', () => {
  if (!window.Stroke.user) return;

  const { user, apiFetch, parseCSV, istInputToUTC, nowIST, toISTString, getSignatures } = window.Stroke;
  const {
    GMAIL_CLIP_BYTES, SAFE_COLOURS, escapeHtml, fillTags, unknownTags,
    darkModeColour, unreadableIn, cleanLink, renderMailer, addSignature
  } = window.Mailer;

  const $ = id => document.getElementById(`hm-${id}`);
  const view = document.getElementById('html-merge-view');
  const radios = name => view.querySelectorAll(`input[name="${name}"]`);
  const checked = name => view.querySelector(`input[name="${name}"]:checked`).value;

  const DRAFT_KEY = `stroke_html_draft:${user.email}`;
  const MAX_PICTURE_BYTES = 5 * 1024 * 1024;
  const HEAVY_FIRST_GIF = 500 * 1024;
  const HEAVY_MAILER = 1.5 * 1024 * 1024;
  const LOOK_NAMES = { light: 'light mode', partial: 'dark mode (Gmail on Android)', full: 'dark mode (Gmail on iPhone, Outlook)' };

  /* ── State ── */

  const newStep = timing => ({ mode: 'builder', blocks: [], background: '#000000', html: '', signature: null, ...timing });
  const newDesign = () => ({ action: 'bulkSend', subject: '', cc: '', steps: [newStep()] });

  let design = loadDraft() || newDesign();
  let active = 0;          // index of the email being designed
  let headers = [];
  let rows = [];
  let rowIndex = 0;
  let editingId = null;    // campaign being edited, or null for a new one
  let setup = null;        // which outside services the server has
  const brokenPictures = new Set();

  const step = () => design.steps[active];

  function loadDraft() {
    try {
      return JSON.parse(localStorage.getItem(DRAFT_KEY));
    } catch {
      return null;
    }
  }

  function saveDraft() {
    if (editingId) return;
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(design));
    } catch {
      // Storage is full or blocked: the page still works, only without a saved draft
    }
  }

  async function api(path, options) {
    const res = await apiFetch(path, options);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `The server answered with an error (${res.status})`);
    return data;
  }

  const postJson = (path, body, method = 'POST') =>
    api(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

  /* ── Building the email ── */

  function bodyOf(s) {
    const html = s.mode === 'code' ? s.html : s.blocks.length ? renderMailer(s) : '';
    return html && addSignature(html, s.signature?.html);
  }

  const formatSize = bytes => (bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);
  const isGif = block => block.contentType === 'image/gif' || /\.gif($|[?#])/i.test(block.url);

  /** Things worth fixing before this email goes out. */
  function problemsIn(s) {
    const html = bodyOf(s);
    if (!html) return ['This email is empty.'];
    const problems = [];

    const texts = s === design.steps[0] ? [design.subject, design.cc, html] : [html];
    const unknown = headers.length ? unknownTags(texts.join('\n'), headers) : [];
    if (unknown.length) problems.push(`Not a column in your CSV: ${unknown.map(tag => `{{${tag}}}`).join(', ')}. It will be sent as typed.`);

    const pictures = [...new DOMParser().parseFromString(html, 'text/html').images];
    if (pictures.some(img => !/^https:\/\/|^\{\{/i.test(img.getAttribute('src') || ''))) {
      problems.push('A picture does not have a public https link, so people will not see it.');
    }
    const noAlt = pictures.filter(img => !img.alt.trim()).length;
    if (noAlt) problems.push(`${noAlt} ${noAlt === 1 ? 'picture has' : 'pictures have'} no description. Some mail apps hide pictures at first and show the description instead.`);

    const bytes = new Blob([html]).size;
    if (bytes > GMAIL_CLIP_BYTES * 0.9) problems.push(`The HTML is ${formatSize(bytes)}. Gmail cuts emails off at about 102 KB.`);

    if (s.mode === 'builder') problems.push(...builderProblems(s));
    return problems;
  }

  function builderProblems(s) {
    const problems = [];
    const pictures = s.blocks.filter(block => block.type === 'picture');

    const broken = pictures.filter(block => brokenPictures.has(block.url));
    if (broken.length) problems.push(`Could not load: ${broken.map(block => block.name).join(', ')}.`);

    const total = pictures.reduce((sum, block) => sum + (block.size || 0), 0);
    if (total > HEAVY_MAILER) problems.push(`The pictures add up to ${formatSize(total)}. About 1 MB loads quickly on phones.`);
    const first = pictures[0];
    if (first && isGif(first) && first.size > HEAVY_FIRST_GIF) {
      problems.push(`The first GIF is ${formatSize(first.size)}. Under 500 KB starts playing almost at once.`);
    }

    s.blocks.forEach((block, i) => {
      if (block.type === 'picture') {
        if (block.link && !cleanLink(block.link)) problems.push(`The link on picture ${i + 1} is not valid.`);
        return;
      }
      if (!block.heading && !block.text && !block.buttonLabel && !block.footer) problems.push(`Text section ${i + 1} is empty.`);
      if (block.buttonLabel && !cleanLink(block.buttonLink)) problems.push(`The button "${block.buttonLabel}" has no valid link, so it is left out.`);

      const { background, text, button, buttonText } = block.colours;
      const unreadable = new Set([
        ...unreadableIn(text, background),
        ...(block.buttonLabel ? unreadableIn(buttonText, button) : [])
      ]);
      if (unreadable.size) problems.push(`The colours in text section ${i + 1} are hard to read in ${[...unreadable].map(look => LOOK_NAMES[look]).join(' and ')}.`);
    });
    return problems;
  }

  /* ── Preview ── */

  let previewTimer;
  function changed() {
    saveDraft();
    clearTimeout(previewTimer);
    previewTimer = setTimeout(renderPreview, 200);
  }

  function renderPreview() {
    const row = rows[rowIndex] || [];
    const isReply = design.action === 'threadedFollowup' || active > 0;
    $('preview-subject').textContent = isReply ? '' : fillTags(design.subject, headers, row) || '(no subject)';

    const frame = $('preview');
    const look = $('look').value;
    const scroll = frame.contentWindow?.scrollY || 0;
    frame.className = $('device').value;
    frame.onload = () => {
      const doc = frame.contentDocument;
      doc.head.insertAdjacentHTML('beforeend', '<style>a{pointer-events:none}</style>');
      if (look !== 'light') recolour(doc, look);
      frame.contentWindow.scrollTo(0, scroll);
    };
    frame.srcdoc = fillTags(bodyOf(step()), headers, row, { html: true }) ||
      '<p style="font-family:sans-serif;color:#777;text-align:center;margin-top:120px">Add pictures or paste HTML to see your mailer.</p>';
    $('look-help').hidden = look === 'light';

    $('row-nav').hidden = !rows.length;
    $('row-count').textContent = `${rowIndex + 1} of ${rows.length}`;
    $('prev').disabled = rowIndex === 0;
    $('next').disabled = rowIndex >= rows.length - 1;

    const problems = problemsIn(step());
    $('checks').innerHTML = problems.length
      ? problems.map(problem => `<li>${escapeHtml(problem)}</li>`).join('')
      : '<li class="ok">No problems found.</li>';
  }

  /** Recolour the preview the way a mail app does in dark mode. */
  function recolour(doc, mode) {
    // Read every colour first: changing one element also changes what its children inherit
    const colours = [doc.body, ...doc.body.querySelectorAll('*')].map(element => {
      const style = frameStyle(element);
      return { element, text: style.color, background: style.backgroundColor };
    });
    doc.documentElement.style.background = darkModeColour('#ffffff', 'background', mode);
    for (const { element, text, background } of colours) {
      element.style.setProperty('color', darkModeColour(text, 'text', mode), 'important');
      if (!/^rgba\(.*, 0\)$/.test(background)) {
        element.style.setProperty('background-color', darkModeColour(background, 'background', mode), 'important');
      }
    }
  }
  const frameStyle = element => element.ownerDocument.defaultView.getComputedStyle(element);

  /* ── Page sections ── */

  function renderAll() {
    const isReply = design.action === 'threadedFollowup';
    const editing = editingId !== null;
    radios('hmAction').forEach(radio => { radio.checked = radio.value === design.action; });
    $('reply-help').hidden = !isReply;
    $('recipients').hidden = editing;
    $('timing').hidden = editing;
    $('editing').hidden = !editing;
    $('title').textContent = editing ? 'Edit HTML campaign' : 'New HTML mail merge';
    $('launch').textContent = editing ? 'Save changes' : 'Send / schedule mailer';

    $('subject').value = design.subject;
    $('cc').value = design.cc;
    renderTags();
    renderSteps();
    renderStep();
  }

  function renderTags() {
    $('tags').hidden = !headers.length;
    $('tag-list').innerHTML = headers.map(header =>
      `<button type="button" class="chip" data-tag="${escapeHtml(header)}">${escapeHtml(`{{${header}}}`)}</button>`).join('');
    $('location').innerHTML = '<option value="">Select location column</option>' +
      headers.map(header => `<option value="${escapeHtml(header)}">${escapeHtml(header)}</option>`).join('');
  }

  function stepName(i) {
    if (i === 0) return design.action === 'threadedFollowup' ? 'Reply' : 'First email';
    return `Follow-up ${i}`;
  }

  function renderSteps() {
    const canChange = editingId === null;
    $('steps').innerHTML = design.steps.map((_, i) => `<span class="hm-step">
        <button type="button" role="tab" aria-selected="${i === active}" data-step="${i}">${stepName(i)}</button>
        ${canChange && i > 0 ? `<button type="button" class="icon-btn icon-btn-bare" data-remove-step="${i}" aria-label="Remove ${stepName(i)}">✕</button>` : ''}
      </span>`).join('') + (canChange ? '<button type="button" class="hm-add-step" id="hm-add-step">+ Add follow-up</button>' : '');
  }

  function renderStep() {
    const s = step();
    $('followup-time').hidden = active === 0;
    $('day').value = s.dayOffset ?? '';
    $('time').value = s.time ?? '';
    $('envelope').hidden = active > 0;
    $('subject-field').hidden = design.action === 'threadedFollowup';
    $('same-thread').hidden = active === 0 && design.action !== 'threadedFollowup';
    radios('hmMode').forEach(radio => { radio.checked = radio.value === s.mode; });
    $('builder').hidden = s.mode !== 'builder';
    $('code').hidden = s.mode !== 'code';
    $('html').value = s.html;
    $('background').value = s.background;
    renderSignatures();
    renderBlocks();
    renderPreview();
  }

  function renderSignatures() {
    const current = step().signature;
    const signatures = getSignatures();
    // A campaign keeps the signature it was designed with, even if that one has since been deleted
    const options = current && !signatures.some(sig => String(sig.id) === current.id)
      ? [...signatures, { id: current.id, name: current.name }]
      : signatures;
    $('signature').innerHTML = '<option value="">No signature</option>' +
      options.map(sig => `<option value="${escapeHtml(sig.id)}">${escapeHtml(sig.name)}</option>`).join('');
    $('signature').value = current?.id || '';
  }

  /* ── Builder blocks ── */

  const field = (label, name, value, placeholder = '') =>
    `<label>${label}<input type="text" data-field="${name}" value="${escapeHtml(value)}" placeholder="${escapeHtml(placeholder)}" /></label>`;
  const area = (label, name, value) =>
    `<label>${label}<textarea rows="3" data-field="${name}">${escapeHtml(value)}</textarea></label>`;

  function pictureFields(block) {
    return `${field('Description, shown while the picture loads', 'alt', block.alt, 'e.g. Workshop on 24 January, 5 PM')}
      ${field('Open this link when clicked (optional)', 'link', block.link, 'https://')}
      ${isGif(block) ? '<div class="hm-first-frame"><canvas width="192" height="0"></canvas><span>Older Outlook on Windows shows only this first frame, so it should make sense on its own.</span></div>' : ''}`;
  }

  function sectionFields(block) {
    const palette = SAFE_COLOURS.find(p => ['background', 'text', 'button', 'buttonText'].every(key => p[key] === block.colours[key]));
    const colour = (label, key) => `<label>${label}<input type="color" data-colour="${key}" value="${escapeHtml(block.colours[key])}" /></label>`;
    return `${field('Heading', 'heading', block.heading)}
      ${area('Text', 'text', block.text)}
      ${field('Button text', 'buttonLabel', block.buttonLabel, 'e.g. Join WhatsApp Group')}
      ${field('Button link', 'buttonLink', block.buttonLink, 'https://')}
      ${area('Small print', 'footer', block.footer)}
      <label>Alignment<select data-field="align">
        <option value="center">Centre</option><option value="left" ${block.align === 'left' ? 'selected' : ''}>Left</option>
      </select></label>
      <label>Colours<select data-palette>
        ${SAFE_COLOURS.map(p => `<option value="${p.id}" ${p === palette ? 'selected' : ''}>${escapeHtml(p.name)}</option>`).join('')}
        <option value="" ${palette ? '' : 'selected'}>My own colours</option>
      </select></label>
      <div class="hm-colours">${colour('Background', 'background')}${colour('Text', 'text')}${colour('Button', 'button')}${colour('Button text', 'buttonText')}</div>
      <small class="help-text">The listed colours stay readable in light and dark mode.</small>`;
  }

  function renderBlocks() {
    const { blocks } = step();
    $('blocks').innerHTML = blocks.map((block, i) => {
      const isPicture = block.type === 'picture';
      const details = isPicture ? [isGif(block) ? 'GIF' : 'Picture', block.size && formatSize(block.size)].filter(Boolean).join(', ') : 'Text section';
      return `<li class="hm-block" data-index="${i}">
        <div class="hm-block-head">
          <span class="hm-grip" title="Drag to reorder" aria-hidden="true">⠿</span>
          ${isPicture ? `<img class="hm-thumb" src="${escapeHtml(block.url)}" alt="" />` : ''}
          <span class="hm-block-name">${escapeHtml(isPicture ? block.name : block.heading || block.buttonLabel || 'Text section')}<small>${details}</small></span>
          <button type="button" class="icon-btn" data-move="-1" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
          <button type="button" class="icon-btn" data-move="1" aria-label="Move down" ${i === blocks.length - 1 ? 'disabled' : ''}>↓</button>
          <button type="button" class="icon-btn" data-toggle aria-expanded="${!!block.open}" aria-label="Edit details">✎</button>
          <button type="button" class="icon-btn" data-remove aria-label="Remove">✕</button>
        </div>
        ${block.open ? `<div class="hm-block-body">${isPicture ? pictureFields(block) : sectionFields(block)}</div>` : ''}
      </li>`;
    }).join('');

    view.querySelectorAll('.hm-block').forEach(item => {
      const thumb = item.querySelector('.hm-thumb');
      if (!thumb) return;
      const { url } = step().blocks[item.dataset.index];
      thumb.addEventListener('error', () => { brokenPictures.add(url); renderPreview(); });
      thumb.addEventListener('load', () => {
        brokenPictures.delete(url);
        const canvas = item.querySelector('canvas');
        if (!canvas) return;
        canvas.height = canvas.width * thumb.naturalHeight / thumb.naturalWidth;
        canvas.getContext('2d').drawImage(thumb, 0, 0, canvas.width, canvas.height); // draws a GIF's first frame
      });
    });
  }

  function blocksChanged() {
    renderBlocks();
    changed();
  }

  function addPicture({ url, name, size, content_type: contentType }) {
    step().blocks.push({ type: 'picture', url, name, size, contentType, alt: '', link: '' });
    blocksChanged();
  }

  const blockOf = element => step().blocks[element.closest('.hm-block').dataset.index];

  function moveBlock(from, to) {
    const { blocks } = step();
    blocks.splice(to, 0, ...blocks.splice(from, 1));
    blocksChanged();
  }

  $('blocks').addEventListener('click', e => {
    const button = e.target.closest('button');
    if (!button) return;
    const index = Number(button.closest('.hm-block').dataset.index);
    if (button.dataset.move) {
      moveBlock(index, index + Number(button.dataset.move));
    } else if ('toggle' in button.dataset) {
      blockOf(button).open = !blockOf(button).open;
      blocksChanged();
    } else {
      step().blocks.splice(index, 1);
      blocksChanged();
    }
  });

  $('blocks').addEventListener('input', e => {
    const block = blockOf(e.target);
    const { field: name, colour } = e.target.dataset;
    if (name) block[name] = e.target.value;
    if (colour) {
      block.colours[colour] = e.target.value;
      e.target.closest('.hm-block').querySelector('[data-palette]').value = '';
    }
    changed();
  });

  $('blocks').addEventListener('change', e => {
    if (!('palette' in e.target.dataset) || !e.target.value) return;
    const { background, text, button, buttonText } = SAFE_COLOURS.find(p => p.id === e.target.value);
    blockOf(e.target).colours = { background, text, button, buttonText };
    blocksChanged();
  });

  // Rows are draggable only from the grip, so text in the fields can still be selected
  let dragFrom = null;
  $('blocks').addEventListener('mousedown', e => {
    const item = e.target.closest('.hm-block');
    if (item) item.draggable = e.target.classList.contains('hm-grip');
  });
  $('blocks').addEventListener('dragstart', e => {
    const item = e.target.closest('.hm-block');
    dragFrom = Number(item.dataset.index);
    item.classList.add('dragging');
  });
  $('blocks').addEventListener('dragover', e => {
    if (dragFrom === null) return;
    e.preventDefault();
    const target = e.target.closest('.hm-block');
    view.querySelectorAll('.hm-block').forEach(item => item.classList.toggle('drop-target', item === target));
  });
  $('blocks').addEventListener('drop', e => {
    if (dragFrom === null) return;
    e.preventDefault();
    const target = e.target.closest('.hm-block');
    if (target) moveBlock(dragFrom, Number(target.dataset.index));
  });
  $('blocks').addEventListener('dragend', () => {
    dragFrom = null;
    view.querySelectorAll('.hm-block').forEach(item => item.classList.remove('dragging', 'drop-target'));
  });

  /* ── Adding pictures and sections ── */

  function uploadStatus(message) {
    $('upload-status').hidden = !message;
    $('upload-status').textContent = message;
  }

  $('upload').addEventListener('change', async e => {
    const files = [...e.target.files];
    e.target.value = '';
    const failed = [];
    for (const [i, file] of files.entries()) {
      uploadStatus(`Uploading ${i + 1} of ${files.length}: ${file.name}`);
      try {
        if (file.size > MAX_PICTURE_BYTES) throw new Error('pictures can be up to 5 MB');
        addPicture(await api(`/api/html-mailer/pictures?name=${encodeURIComponent(file.name)}`, {
          method: 'POST', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file
        }));
      } catch (err) {
        failed.push(`${file.name}: ${err.message}`);
      }
    }
    uploadStatus(failed.length ? `Not uploaded. ${failed.join(' ')}` : '');
  });
  $('upload-label').addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); $('upload').click(); }
  });

  $('add-link').addEventListener('click', () => {
    const entered = prompt('Paste the link of a picture or GIF (a GitHub file page works too):');
    if (!entered?.trim()) return;
    // A GitHub file page is a web page; the raw address is the picture itself
    const url = entered.trim().replace(/^https:\/\/github\.com\/([^/]+\/[^/]+)\/(?:blob|raw)\//, 'https://raw.githubusercontent.com/$1/');
    if (!/^https:\/\//i.test(url)) return alert('The link must start with https://');
    addPicture({ url, name: decodeURIComponentSafe(url.split(/[?#]/)[0].split('/').pop()) || url });
  });

  function decodeURIComponentSafe(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  $('add-section').addEventListener('click', () => {
    const { background, text, button, buttonText } = SAFE_COLOURS[0];
    step().blocks.push({
      type: 'section', heading: '', text: '', buttonLabel: '', buttonLink: '', footer: '', align: 'center',
      colours: { background, text, button, buttonText }, open: true
    });
    blocksChanged();
  });

  let library = [];
  $('open-library').addEventListener('click', async () => {
    const panel = $('library');
    panel.hidden = !panel.hidden;
    if (panel.hidden) return;
    panel.innerHTML = '<p>Loading your pictures…</p>';
    try {
      library = await api('/api/html-mailer/pictures');
      renderLibrary();
    } catch (err) {
      panel.innerHTML = `<p>${escapeHtml(err.message)}</p>`;
    }
  });

  function renderLibrary() {
    $('library').innerHTML = library.map((picture, i) => `<figure>
        <button type="button" class="hm-pick" data-pick="${i}" aria-label="Add ${escapeHtml(picture.name)}"><img src="${escapeHtml(picture.url)}" alt="" loading="lazy" /></button>
        <figcaption title="${escapeHtml(picture.name)}">${escapeHtml(picture.name)}</figcaption>
        <button type="button" class="link-btn" data-delete="${i}">Delete</button>
      </figure>`).join('') || '<p>Pictures you upload appear here, ready to use again.</p>';
  }

  $('library').addEventListener('click', async e => {
    const button = e.target.closest('button');
    if (!button) return;
    if (button.dataset.pick) return addPicture(library[button.dataset.pick]);

    const picture = library[button.dataset.delete];
    if (!confirm(`Delete ${picture.name}?\n\nIt will also disappear from every email already sent with it.`)) return;
    try {
      await postJson('/api/html-mailer/pictures', { id: picture.id }, 'DELETE');
      library = library.filter(p => p !== picture);
      renderLibrary();
    } catch (err) {
      alert(err.message);
    }
  });

  /* ── Fields ── */

  function bind(id, apply) {
    $(id).addEventListener('input', e => { apply(e.target.value); changed(); });
  }
  bind('subject', value => { design.subject = value; });
  bind('cc', value => { design.cc = value; });
  bind('html', value => { step().html = value; });
  bind('background', value => { step().background = value; });
  bind('day', value => { step().dayOffset = Math.max(0, Number(value) || 0); });
  bind('time', value => { step().time = value; });

  $('signature').addEventListener('change', e => {
    const signature = getSignatures().find(sig => String(sig.id) === e.target.value);
    step().signature = signature ? { id: String(signature.id), name: signature.name, html: signature.content } : null;
    changed();
  });
  document.addEventListener('stroke:signatures', renderSignatures);

  // Tag chips type into the field that was used last
  let lastField = null;
  view.addEventListener('focusin', e => {
    if (e.target.matches('input[type="text"], textarea')) lastField = e.target;
  });
  $('tag-list').addEventListener('click', e => {
    const { tag } = e.target.dataset;
    if (!tag) return;
    const target = lastField?.isConnected && lastField.offsetParent ? lastField : $('subject');
    target.setRangeText(`{{${tag}}}`, target.selectionStart, target.selectionEnd, 'end');
    target.dispatchEvent(new Event('input', { bubbles: true }));
    target.focus();
  });

  radios('hmAction').forEach(radio => radio.addEventListener('change', () => {
    design.action = radio.value;
    saveDraft();
    renderAll();
  }));

  radios('hmMode').forEach(radio => radio.addEventListener('change', () => {
    const s = step();
    if (radio.value === 'code') {
      if (s.blocks.length) s.html = renderMailer(s);
    } else if (s.blocks.length && s.html !== renderMailer(s) &&
        !confirm('Go back to the builder?\n\nChanges you made in the HTML code will be lost.')) {
      view.querySelector('input[name="hmMode"][value="code"]').checked = true;
      return;
    }
    s.mode = radio.value;
    saveDraft();
    renderStep();
  }));

  $('steps').addEventListener('click', e => {
    const button = e.target.closest('button');
    if (!button) return;
    if (button.dataset.step) {
      active = Number(button.dataset.step);
    } else if (button.dataset.removeStep) {
      if (!confirm(`Remove ${stepName(Number(button.dataset.removeStep))}?`)) return;
      design.steps.splice(Number(button.dataset.removeStep), 1);
      active = 0;
    } else {
      const lastDay = design.steps[design.steps.length - 1].dayOffset || 0;
      design.steps.push(newStep({ dayOffset: Math.min(7, lastDay + 2), time: '10:00' }));
      active = design.steps.length - 1;
    }
    saveDraft();
    renderSteps();
    renderStep();
  });

  ['look', 'device'].forEach(id => $(id).addEventListener('change', renderPreview));
  $('prev').addEventListener('click', () => { rowIndex--; renderPreview(); });
  $('next').addEventListener('click', () => { rowIndex++; renderPreview(); });

  /* ── CSV ── */

  async function loadCsv(file) {
    const [head, ...data] = parseCSV((await file.text()).replace(/^\uFEFF/, ''));
    if (!data.length) return alert('The CSV needs a header row and at least one more row.');
    headers = head;
    rows = data;
    rowIndex = 0;
    $('csv-text').innerHTML = `<strong>${escapeHtml(file.name)}</strong>: ${rows.length} rows, ${headers.length} columns`;
    renderTags();
    renderPreview();
  }
  $('csv').addEventListener('change', e => {
    if (e.target.files[0]) loadCsv(e.target.files[0]);
    e.target.value = '';
  });
  $('csv-drop').addEventListener('dragover', e => { e.preventDefault(); $('csv-drop').classList.add('dragover'); });
  $('csv-drop').addEventListener('dragleave', () => $('csv-drop').classList.remove('dragover'));
  $('csv-drop').addEventListener('drop', e => {
    e.preventDefault();
    $('csv-drop').classList.remove('dragover');
    if (e.dataTransfer.files[0]) loadCsv(e.dataTransfer.files[0]);
  });

  /* ── Timing ── */

  radios('hmTiming').forEach(radio => radio.addEventListener('change', () => {
    $('schedule').hidden = radio.value !== 'schedule';
    $('schedule-time').min = toISTString(nowIST());
    $('schedule-time').value ||= toISTString(new Date(nowIST().getTime() + 60 * 60 * 1000));
  }));
  $('local-time').addEventListener('change', e => {
    $('location-wrap').hidden = !e.target.checked;
    $('schedule-help').textContent = e.target.checked ? "Time is in each recipient's timezone." : 'Time is in IST.';
  });

  /* ── Test and send ── */

  function status(message, isError = false) {
    $('status').textContent = message;
    $('status').className = `progress-text ${isError ? 'status-error' : ''}`;
  }

  async function whileBusy(button, message, job) {
    button.disabled = true;
    status(message);
    try {
      status(await job());
    } catch (err) {
      status(err.message, true);
    } finally {
      button.disabled = false;
    }
  }

  $('test').addEventListener('click', () => {
    if (!bodyOf(step())) return status('This email is empty.', true);
    whileBusy($('test'), 'Sending the test…', async () => {
      const { sentTo } = await postJson('/api/html-mailer/test', {
        subjectTemplate: design.subject, bodyTemplate: bodyOf(step()), headers, row: rows[rowIndex] || []
      });
      return `Test of "${stepName(active)}" sent to ${sentTo}.`;
    });
  });

  /** The first thing that makes sending impossible, or null. */
  function blocker() {
    const isReply = design.action === 'threadedFollowup';
    if (!editingId) {
      if (!rows.length) return 'Upload a CSV file first.';
      if (!headers.some(h => h.toLowerCase().includes('email'))) return 'The CSV needs a column with "email" in its name.';
      if (isReply && !headers.some(h => h.toLowerCase().includes('threadid'))) return 'Replies need the log of an earlier merge, with its threadId column.';
      if (checked('hmTiming') === 'schedule') {
        if (!$('schedule-time').value) return 'Pick a date and time.';
        if ($('local-time').checked && !$('location').value) return 'Pick the location column.';
      }
    }
    if (!isReply && !design.subject.trim()) return 'Write a subject.';
    const empty = design.steps.findIndex(s => !bodyOf(s));
    if (empty !== -1) return `${stepName(empty)} is empty.`;
    const untimed = design.steps.findIndex((s, i) => i > 0 && !s.time);
    return untimed === -1 ? null : `Pick a time for ${stepName(untimed)}.`;
  }

  function campaignPayload() {
    const isReply = design.action === 'threadedFollowup';
    const followups = design.steps.slice(1).map(s => ({ dayOffset: s.dayOffset, time: s.time, bodyTemplate: bodyOf(s) }));
    const bodyTemplate = bodyOf(design.steps[0]);
    return {
      subjectTemplate: design.subject,
      bodyTemplate,
      ccTemplate: design.cc,
      // Replies are all follow-ups to the server; the first one uses the launch time instead of a day
      followups: isReply ? [{ isImplicit: true, bodyTemplate }, ...followups] : followups,
      layout: design
    };
  }

  $('launch').addEventListener('click', () => {
    const reason = blocker();
    if (reason) return status(reason, true);

    const warnings = design.steps.flatMap((s, i) => problemsIn(s).map(problem => `${stepName(i)}: ${problem}`));
    const question = editingId ? 'Save these changes?' : `Send this mailer to the ${rows.length} rows in your CSV?`;
    if (!confirm([question, ...warnings].join('\n\n'))) return;
    whileBusy($('launch'), editingId ? 'Saving…' : 'Queueing emails…', editingId ? saveCampaign : launchCampaign);
  });

  async function launchCampaign() {
    const isScheduled = checked('hmTiming') === 'schedule';
    const localTime = isScheduled && $('local-time').checked;
    const time = $('schedule-time').value;
    const { count } = await postJson('/api/html-campaigns/create', {
      ...campaignPayload(),
      action: design.action,
      csvData: rows,
      headers,
      scheduledAt: !isScheduled ? new Date().toISOString() : localTime ? time : istInputToUTC(time),
      timezoneMode: localTime ? 'recipient' : 'global',
      timezoneColumn: localTime ? $('location').value : null
    });
    if (!isScheduled) apiFetch('/api/cron/process').catch(() => {}); // start now instead of at the next minute
    loadCampaigns();
    return `${count} emails ${isScheduled ? 'scheduled' : 'queued'}. You can close this tab.`;
  }

  async function saveCampaign() {
    const { updatedEmails } = await postJson('/api/html-campaigns/update', { ...campaignPayload(), campaignId: editingId });
    stopEditing();
    loadCampaigns();
    return `${updatedEmails} unsent emails updated.`;
  }

  /* ── Campaign list ── */

  async function loadCampaigns() {
    const table = $('campaigns');
    const message = text => { table.innerHTML = `<tr><td colspan="5" class="table-empty">${escapeHtml(text)}</td></tr>`; };
    if (setup && !setup.database) return message('Your HTML campaigns will appear here.');
    try {
      const campaigns = await api('/api/html-campaigns/list');
      if (!campaigns.length) return message('No HTML campaigns yet.');
      table.innerHTML = campaigns.map(c => {
        const counts = [['sent', c.sent], ['pending', c.pending], ['failed', c.failed], ['replied', c.skipped]]
          .filter(([name, count]) => count || name === 'sent').map(([name, count]) => `${count} ${name}`).join(' / ');
        const open = c.status !== 'cancelled' && c.pending > 0;
        return `<tr data-id="${escapeHtml(c.id)}">
          <td>${c.action === 'threadedFollowup' ? 'Replies to an earlier merge' : escapeHtml(c.subject_template || '')}</td>
          <td><span class="status-${escapeHtml(c.status)}">${escapeHtml(c.status)}</span></td>
          <td>${counts}</td>
          <td>${new Date(c.created_at).toLocaleString()}</td>
          <td><div class="hm-actions">
            <button type="button" class="btn btn-ghost btn-sm" data-do="log" title="Download the send log, needed to send replies later">⬇ CSV</button>
            ${open ? `<button type="button" class="btn btn-ghost btn-sm" data-do="edit">Edit</button>
              <button type="button" class="btn btn-danger-ghost btn-sm" data-do="cancel">Cancel</button>` : ''}
          </div></td>
        </tr>`;
      }).join('');
    } catch (err) {
      message(err.message);
    }
  }

  const campaignActions = {
    async log(id) {
      const res = await apiFetch(`/api/html-campaigns/export?campaignId=${id}`);
      if (!res.ok) throw new Error('Could not download the log.');
      const link = document.createElement('a');
      link.href = URL.createObjectURL(await res.blob());
      link.download = `html_campaign_${id}_log.csv`;
      link.click();
      URL.revokeObjectURL(link.href);
    },
    async edit(id) {
      const campaign = await api(`/api/html-campaigns/details?campaignId=${id}`);
      if (!campaign.csv_data || !campaign.layout) throw new Error('This campaign is too old to edit.');
      editingId = id;
      design = campaign.layout;
      headers = campaign.headers;
      rows = campaign.csv_data;
      active = rowIndex = 0;
      status('');
      renderAll();
      view.scrollIntoView();
    },
    async cancel(id) {
      if (!confirm('Cancel every email in this campaign that has not been sent yet?')) return;
      await postJson('/api/html-campaigns/delete', { campaignId: id });
      if (editingId === id) stopEditing();
      await loadCampaigns();
    }
  };

  $('campaigns').addEventListener('click', async e => {
    const button = e.target.closest('[data-do]');
    if (!button) return;
    button.disabled = true;
    try {
      await campaignActions[button.dataset.do](button.closest('tr').dataset.id);
    } catch (err) {
      alert(err.message);
    } finally {
      button.disabled = false;
    }
  });

  function stopEditing() {
    editingId = null;
    design = loadDraft() || newDesign();
    headers = [];
    rows = [];
    active = rowIndex = 0;
    $('csv-text').innerHTML = 'Drop a <strong>.csv</strong> file here or click to browse';
    renderAll();
  }
  $('stop-editing').addEventListener('click', () => { stopEditing(); status(''); });

  /* ── Opening the page ── */

  async function openPage() {
    if (location.hash !== '#html-mail-merge') return;
    try {
      setup = await api('/api/html-mailer/setup');
      const missing = [!setup.database && 'its own database', !setup.pictures && 'picture hosting'].filter(Boolean);
      $('setup').hidden = !missing.length;
      $('setup').textContent = `Not connected yet: ${missing.join(' and ')}. ` + (setup.database
        ? 'You can still add pictures by link and send.'
        : 'You can design and test a mailer, but not send it to a list.') + ' Steps are in docs/html-mail-merge-setup.md.';
    } catch (err) {
      console.error('Setup check failed:', err);
    }
    loadCampaigns();
  }
  window.addEventListener('hashchange', openPage);
  renderAll();
  openPage();
});
