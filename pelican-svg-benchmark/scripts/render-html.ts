import type { Anomaly, Attempt, Benchmark, SvgStats, Trial } from '#pelican/types';

type SvgRecord = { title: string; filename: string; svg: string };
type RegisterSvg = (title: string, svg: string) => number;

const escapeHtml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');
const display = (value: string | number | null | undefined) => value == null ? '—' : escapeHtml(String(value));
const count = (value: number | null | undefined) => typeof value === 'number' ? value.toLocaleString('en-US') : '—';
const duration = (ms: number | null | undefined) => ms == null ? '—' : `${(ms / 1000).toFixed(2)} s`;
const lastAttempt = (trial: Trial) => trial.attempts.at(-1);
const elapsed = (trial: Trial) => trial.attempts.length ? trial.attempts.reduce((sum, attempt) => sum + attempt.elapsedMs, 0) : null;
const animation = (svg: SvgStats) => [svg.cssKeyframes && 'CSS', svg.smil && 'SMIL'].filter(Boolean).join(' + ') || '无动画';
const field = (label: string, value: string) => `<div><dt>${label}</dt><dd>${value}</dd></div>`;
const textBlock = (label: string, text: string) => `<details><summary>${label}</summary><pre>${escapeHtml(text)}</pre></details>`;
const badge = (kind: 'ok' | 'error' | 'warn' | 'info', label: string) => `<span class="badge ${kind}">${escapeHtml(label)}</span>`;

const distinctAnomalies = (anomalies: Anomaly[]) => [...new Map(anomalies.map(anomaly => [JSON.stringify([anomaly.code, anomaly.detail]), anomaly])).values()];
const trialAnomalies = (trial: Trial) => distinctAnomalies([...trial.anomalies, ...trial.attempts.flatMap(attempt => attempt.anomalies)]);
const anomalyList = (anomalies: Anomaly[]) => `<ul class="anomalies">${anomalies.map(({ code, detail }) =>
  `<li><strong>${escapeHtml(code)}</strong> · ${escapeHtml(detail)}</li>`).join('')}</ul>`;

const renderAnomalySummary = (groups: Benchmark[]) => `<section class="panel" aria-labelledby="anomaly-title">
  <h2 id="anomaly-title">中转站取证与异常摘要</h2>
  ${groups.length ? groups.map(({ label, trials, probe }) => {
    const trialIssues = trials.flatMap(trial => trialAnomalies(trial).map(({ code, detail }) =>
      ({ code, detail: `${trial.model} · 第 ${trial.round} 轮：${detail}` })));
    const probeIssues = probe?.fingerprints.flatMap(fingerprint => distinctAnomalies(fingerprint.attempts.flatMap(attempt => attempt.anomalies))) ?? [];
    const totals = new Map<string, number>();
    for (const { code } of [...trialIssues, ...probeIssues]) totals.set(code, (totals.get(code) ?? 0) + 1);
    return `<div class="summary-row"><strong>${escapeHtml(label)}</strong>
      ${totals.size ? [...totals].map(([code, total]) => badge('warn', `${code} ×${total}`)).join(' ') : '未记录异常'}
      ${probe?.modelsRawError != null ? badge('error', '模型列表探针报错') : ''}
      ${totals.size ? `<details><summary>查看异常明细</summary>${anomalyList([...trialIssues, ...probeIssues])}</details>` : ''}</div>`;
  }).join('') : '<p>暂无评测组。</p>'}
</section>`;

const trialBadges = (trial: Trial) => {
  const attempt = lastAttempt(trial);
  const svg = attempt?.svg;
  const requestedEffort = trial.attempts[0]?.effortRequested;
  const anomalies = trialAnomalies(trial);
  return [
    svg ? badge('ok', '有 SVG') : badge('error', '无 SVG'),
    svg ? badge('info', animation(svg)) : '',
    attempt && requestedEffort !== attempt.effortRequested ? badge('warn', '本地回退') : '',
    anomalies.some(({ code }) => code === 'EFFORT_DOWNGRADED_BY_RELAY') ? badge('warn', '中转站降档') : '',
    ...[...new Set(anomalies.map(anomaly => anomaly.code))].map(code => badge('error', code)),
  ].join(' ');
};

const renderGroupComparison = (groups: Benchmark[]) => {
  const rows = new Map<string, { round: number; model: string }>();
  const byGroup = groups.map(({ trials }) => Map.groupBy(trials, ({ model, round }) => JSON.stringify([round, model])));
  for (const { trials } of groups) {
    for (const { model, round } of trials) rows.set(JSON.stringify([round, model]), { round, model });
  }
  if (!rows.size) return '';

  return `<section class="panel" aria-labelledby="metrics-title"><h2 id="metrics-title">组间对比</h2>
    <p class="note">按模型和轮次对齐；总耗时累加该轮所有尝试，TTFT、token 和 SVG 指标取最后一次尝试。</p>
    <div class="table-scroll"><table><thead><tr><th scope="col">轮次 / 模型</th>
    ${groups.map(({ label }) => `<th scope="col">${escapeHtml(label)}</th>`).join('')}</tr></thead><tbody>
    ${[...rows].sort(([, first], [, second]) => first.round - second.round).map(([key, { round, model }]) =>
       `<tr><th scope="row">第 ${display(round)} 轮<br>${escapeHtml(model)}</th>${byGroup.map(group =>
        `<td>${group.get(key)?.map(renderMetrics).join('<hr>') ?? '—'}</td>`).join('')}</tr>`).join('')}
    </tbody></table></div></section>`;
};

const renderMetrics = (trial: Trial) => {
  const attempt = lastAttempt(trial);
  const usage = attempt?.usage;
  const tokenDetails = usage?.output_tokens_details ?? usage?.completion_tokens_details;
  const reasoningTokens = tokenDetails && typeof tokenDetails === 'object' && 'reasoning_tokens' in tokenDetails
    ? tokenDetails.reasoning_tokens : undefined;
  return `<div class="badges">${trialBadges(trial)}</div><div>生效 effort <b>${display(trial.effectiveEffort)}</b> · ${trial.attempts.length} 次尝试</div>
    <div>总耗时 ${duration(elapsed(trial))} · TTFT ${duration(attempt?.ttftMs)}</div>
    <div>输入 ${count(usage?.input_tokens ?? usage?.prompt_tokens)} · 指令归因 ${count(attempt?.instructionsTokens)} tokens</div>
    <div>思考 ${count(typeof reasoningTokens === 'number' ? reasoningTokens : undefined)} · 输出 ${count(usage?.output_tokens ?? usage?.completion_tokens)} tokens · SVG ${count(attempt?.svg?.bytes)} B</div>`;
};

const button = (action: string, label: string) => `<button type="button" data-action="${action}">${label}</button>`;
const sourceActions = `${button('source', '查看源码')}${button('copy', '复制 SVG')}${button('download', '下载 SVG')}`;

const renderSvgStats = (svg: SvgStats, recordId: number) => `<div data-record="${recordId}">
  <dl>${field('字节数', count(svg.bytes))}${field('CSS keyframes', svg.cssKeyframes ? '是' : '否')}${field('SMIL', svg.smil ? '是' : '否')}
  ${field('SHA-256', display(svg.sha256))}${field('路径数', count(svg.paths))}${field('动画元素数', count(svg.animationElements))}</dl>
  <div class="actions">${sourceActions}</div></div>`;

const renderAttempt = (attempt: Attempt, index: number, recordId?: number) => `<li>
  <b>#${index + 1} · 请求 effort ${display(attempt.effortRequested)}</b>
  <dl>
    ${field('开始时间', display(attempt.startedAt))}
    ${field('返回模型', display(attempt.returnedModel))}${field('HTTP 状态', display(attempt.httpStatus))}
    ${field('响应状态', display(attempt.responseStatus))}${field('失败类型', display(attempt.failureKind))}
    ${field('耗时 (ms)', display(attempt.elapsedMs))}${field('TTFT (ms)', display(attempt.ttftMs))}
    ${field('Instructions tokens', count(attempt.instructionsTokens))}${field('部分输出字符数', count(attempt.partialOutputChars))}
  </dl>
  ${attempt.rawError != null ? `<p class="error-text"><strong>原始错误</strong></p><pre>${escapeHtml(attempt.rawError)}</pre>` : ''}
  ${attempt.returnedReasoning != null ? textBlock('返回 reasoning', JSON.stringify(attempt.returnedReasoning, null, 2)) : '<p>返回 reasoning：—</p>'}
  ${attempt.usage != null ? textBlock('完整 usage (tokens)', JSON.stringify(attempt.usage, null, 2)) : '<p>usage：—</p>'}
  ${attempt.partialOutputPreview ? textBlock('部分输出预览', attempt.partialOutputPreview) : ''}
  ${attempt.reasoningSummary ? textBlock('思考摘要', attempt.reasoningSummary) : ''}
  ${attempt.svg && recordId != null ? renderSvgStats(attempt.svg, recordId) : '<p>SVG：—</p>'}
  ${attempt.anomalies.length ? anomalyList(attempt.anomalies) : ''}
</li>`;

const renderHistory = (attempts: Attempt[], records: Array<number | undefined>) => `<details>
  <summary>尝试历史（${attempts.length} 次）</summary>
  ${attempts.length ? `<ol class="attempts">${attempts.map((attempt, index) => renderAttempt(attempt, index, records[index])).join('')}</ol>` : '<p>暂无尝试。</p>'}
</details>`;

const registerAttempts = (attempts: Attempt[], title: string, register: RegisterSvg) => attempts.map((attempt, index) => {
  if (!attempt.svg) return undefined;
  return register(`${title} · 尝试 ${index + 1}`, attempt.svg.svg);
});

const frame = (title: string) => `<iframe sandbox="" title="${escapeHtml(title)}" referrerpolicy="no-referrer"></iframe>`;
const renderCard = (trial: Trial, groupLabel: string, register: RegisterSvg) => {
  const title = `${groupLabel} · ${trial.model} · 第 ${trial.round} 轮`;
  const attemptRecords = registerAttempts(trial.attempts, title, register);
  const previewRecord = attemptRecords.at(-1);

  return `<article class="card"${previewRecord != null ? ` data-record="${previewRecord}"` : ''}>
    <header><p class="eyebrow">第 ${display(trial.round)} 轮</p><h3>${escapeHtml(trial.model)}</h3></header>
    <div class="card-stats">${renderMetrics(trial)}</div>
    ${previewRecord != null
      ? `<div class="canvas" data-background="white">${frame(title)}</div>
        <div class="actions">${button('replay', '重播')}${button('preview', '全屏预览')}${sourceActions}</div>`
      : '<div class="canvas unavailable">没有可预览的 SVG</div>'}
    ${trial.anomalies.length ? anomalyList(trial.anomalies) : ''}
    ${renderHistory(trial.attempts, attemptRecords)}
  </article>`;
};

const renderProbe = (probe: NonNullable<Benchmark['probe']>, groupLabel: string, register: RegisterSvg) => `<details>
  <summary>接口探针（${probe.fingerprints.length} 个指纹）</summary>
  <dl>${field('模型列表 HTTP 状态', display(probe.modelsHttpStatus))}${field('模型列表', display(probe.models.join(' / ') || null))}</dl>
  ${probe.modelsRawError != null ? `<p class="error-text"><strong>模型列表原始错误</strong></p><pre>${escapeHtml(probe.modelsRawError)}</pre>` : ''}
  ${probe.fingerprints.map(({ model, protocol, omittedFields, attempts }) => `<section class="fingerprint">
    <h3>${escapeHtml(model)} · ${escapeHtml(protocol)}</h3>
    <p>省略字段：${display(omittedFields.join(', ') || null)}</p>
    ${renderHistory(attempts, registerAttempts(attempts, `${groupLabel} · 探针 ${model} / ${protocol}`, register))}
  </section>`).join('')}
</details>`;

const renderGroup = (group: Benchmark, register: RegisterSvg) => `<section class="group">
  <header class="panel"><h2>${escapeHtml(group.label)}</h2><dl>
    ${field('接口', display(group.apiOrigin))}${field('开始', display(group.startedAt))}
    ${field('结束', display(group.finishedAt ?? '未完成'))}${field('模型', display(group.models.join(' / ') || null))}
  </dl>${group.probe ? renderProbe(group.probe, group.label, register) : ''}</header>
  ${group.trials.length ? `<div class="comparison">${group.trials.map(trial => renderCard(trial, group.label, register)).join('')}</div>` : '<p class="note">暂无试验记录。</p>'}
</section>`;

const backgroundOptions = '<option value="white">纯白</option><option value="grid">浅灰棋盘格</option><option value="dark">深色</option>';
const toolbar = `<nav class="toolbar" aria-label="全局预览控制">
  <label>布局 <select id="view-mode"><option value="comparison">3 列对比</option><option value="large">单列大图</option></select></label>
  <label>画布 <select id="background-mode">${backgroundOptions}</select></label>
  <button type="button" id="replay-all">全部重播</button><span id="feedback" role="status"></span>
</nav>`;

const dialogs = `<dialog id="preview-dialog" class="preview-dialog" aria-labelledby="preview-title">
  <div class="dialog-heading"><h2 id="preview-title">全屏预览</h2><form method="dialog"><button>关闭</button></form></div>
  <div class="actions"><label>画布 <select id="preview-background">${backgroundOptions}</select></label>
    <label>缩放 <input id="zoom" type="range" min="50" max="240" step="10" value="100"> <output id="zoom-level" for="zoom">100%</output></label>
  </div>
  <div class="preview-scroll"><div class="canvas" id="preview-canvas" data-background="white">${frame('全屏 SVG 动画预览')}</div></div>
</dialog>
<dialog id="source-dialog" aria-labelledby="source-title">
  <div class="dialog-heading"><h2 id="source-title">SVG 源码</h2><form method="dialog"><button>关闭</button></form></div>
  <textarea id="source-text" readonly spellcheck="false" aria-label="SVG 源码"></textarea>
  <div class="actions"><button type="button" id="copy-source">复制 SVG</button><span id="source-feedback" role="status"></span></div>
</dialog>`;

const styles = `
  :root{font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;color:#142b2a;background:#eff4ef;--line:#d8e4db;--muted:#4e665f;--accent:#1a6254}
  *{box-sizing:border-box}body{margin:0}main{max-width:1580px;margin:auto;padding:24px clamp(12px,4vw,56px) 56px}
  h1,h2,h3,p,dl{margin:0}.overview,.panel,.card,.toolbar{border:1px solid var(--line);border-radius:16px;background:#fff}
  .overview{padding:clamp(18px,4vw,42px);background:linear-gradient(112deg,#fbfcf1,#e4f1e8)}
  .eyebrow{color:var(--accent);font-size:.75rem;font-weight:750;letter-spacing:.12em}.overview h1{font-size:clamp(2rem,6vw,4.4rem);margin:6px 0}
  .panel{margin-top:16px;padding:16px}.note{margin-top:8px;color:var(--muted);font-size:.85rem}.summary-row{margin-top:10px;overflow-wrap:anywhere}
  details{border-top:1px solid var(--line);margin-top:9px;padding-top:8px}summary{cursor:pointer;color:var(--accent);font-weight:650}
  pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:5px 0;font:13px/1.5 monospace}.error-text{color:#922f28}
  dl{display:flex;flex-wrap:wrap;gap:6px 14px;margin:8px 0;color:var(--muted);font-size:.84rem}dl>div{min-width:0;overflow-wrap:anywhere}dt,dd{display:inline;margin:0}dt::after{content:': '}
  .table-scroll{overflow:auto;margin-top:9px}table{border-collapse:collapse;width:100%;text-align:left;font-size:.85rem;font-variant-numeric:tabular-nums}
  th,td{padding:9px 10px;border-bottom:1px solid var(--line);min-width:11rem;vertical-align:top}thead{color:var(--muted);background:#f5f8f5}
  .toolbar{display:flex;align-items:center;flex-wrap:wrap;gap:8px 15px;margin:16px 0 10px;padding:10px 12px;position:sticky;top:6px;z-index:1;box-shadow:0 6px 18px #1a382015}
  label{display:inline-flex;align-items:center;gap:6px;font-size:.85rem;color:var(--muted)}button,select{border:1px solid #b9cebf;border-radius:7px;padding:6px 9px;background:#f9fcfa;color:#174b3f;font:inherit;font-size:.8rem}
  button{cursor:pointer}button:hover,select:hover{background:#e5f3e9}button:focus-visible,select:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
  .comparison{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px;margin-top:10px;align-items:start}#groups[data-view="large"] .comparison{grid-template-columns:minmax(0,1fr);max-width:1050px;margin-inline:auto}
  .card{min-width:0;padding:12px;overflow-wrap:anywhere}.card h3{font-size:1.08rem;margin-top:2px}.card-stats,.attempts,.fingerprint{font-size:.83rem;line-height:1.55;margin:8px 0}
  .badge{display:inline-block;padding:2px 7px;border-radius:999px;font-size:.73rem;font-weight:750}.badges{margin-bottom:4px}
  .badge.ok{color:#15623b;background:#e2f3e8}.badge.error{color:#922f28;background:#fae8e5}.badge.warn{color:#744700;background:#fff1cc}.badge.info{color:#21546a;background:#e5f1f6}
  .attempts,.anomalies{padding-left:22px}.attempts>li+li{border-top:1px solid var(--line);margin-top:10px;padding-top:10px}.anomalies{font-size:.83rem;color:#744700;overflow-wrap:anywhere}
  .canvas{aspect-ratio:16/10;width:100%;overflow:hidden;border-radius:9px;border:1px solid var(--line)}.canvas[data-background="white"]{background:white}.canvas[data-background="dark"]{background:#1b2326}
  .canvas[data-background="grid"]{background:conic-gradient(#e2e8e5 25%,#f7f9f8 0 50%,#e2e8e5 0 75%,#f7f9f8 0) 0 0/24px 24px}
  iframe{display:block;width:100%;height:100%;border:0;background:transparent}.unavailable{display:grid;place-items:center;background:#f4f6f4;color:var(--muted);text-align:center}
  .actions{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin-top:8px}#feedback,#source-feedback{font-size:.82rem;color:var(--muted)}
  dialog{width:min(93vw,1000px);max-height:92vh;padding:14px;border:1px solid var(--line);border-radius:14px;color:inherit}dialog::backdrop{background:#102720b5}
  .dialog-heading{display:flex;justify-content:space-between;align-items:center;gap:12px;overflow-wrap:anywhere}.preview-dialog{width:100%;height:100%;max-width:none;max-height:none;margin:0;border:0;border-radius:0}
  .preview-dialog[open]{display:grid;grid-template-rows:auto auto minmax(0,1fr)}.preview-scroll{overflow:auto;margin-top:10px;container-type:size}.preview-scroll .canvas{width:calc(min(100cqw,160cqh) * var(--zoom,1))}
  textarea{width:100%;height:min(63vh,540px);padding:10px;border:1px solid var(--line);border-radius:8px;margin-top:9px;font:13px/1.45 monospace;color:inherit}
  @media(max-width:700px){.comparison{gap:6px}.card{padding:6px}.toolbar{position:static}}
`;

const requireElement = <ElementType extends HTMLElement>(id: string) => {
  const element = document.getElementById(id);
  if (!element) throw new Error(`Missing report element: ${id}`);
  return element as ElementType;
};

const createPlayback = () => {
  let replayCount = 0;
  return () => ++replayCount;
};

const nextPlayback = createPlayback();
const loadFrame = (iframe: HTMLIFrameElement | null, svg: string) => {
  if (!iframe) return;

  // Change the image URL on replay so the browser starts a fresh SVG animation.
  const svgUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`${svg.toWellFormed()}<!--playback-${nextPlayback()}-->`)}`;
  // The CSP hash covers only the fixed iframe stylesheet below, never SVG content.
  iframe.srcdoc = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'sha256-3xcRLYP8dkz8PLeOehRsb30tSVVCwSiewgt27akFA3Y='; base-uri 'none'; form-action 'none'"><style>html,body{width:100%;height:100%;margin:0;background:transparent}img{display:block;width:100%;height:100%;object-fit:contain}</style></head><body><img alt="鹈鹕骑自行车 SVG 动画" src="${svgUrl}"></body></html>`;
};

const bindZoom = (previewCanvas: HTMLElement) => {
  const zoom = requireElement<HTMLInputElement>('zoom');
  const zoomLevel = requireElement<HTMLOutputElement>('zoom-level');
  const updateZoom = () => {
    previewCanvas.style.setProperty('--zoom', String(Number(zoom.value) / 100));
    zoomLevel.value = `${zoom.value}%`;
  };
  zoom.addEventListener('input', updateZoom);
  return () => { zoom.value = '100'; updateZoom(); };
};

const bindPreview = (globalBackground: HTMLSelectElement) => {
  const previewDialog = requireElement<HTMLDialogElement>('preview-dialog');
  const previewCanvas = requireElement('preview-canvas');
  const previewFrame = previewCanvas.querySelector('iframe');
  const previewBackground = requireElement<HTMLSelectElement>('preview-background');
  const resetZoom = bindZoom(previewCanvas);
  previewBackground.addEventListener('change', () => { previewCanvas.dataset.background = previewBackground.value; });
  previewDialog.addEventListener('close', () => { previewFrame?.removeAttribute('srcdoc'); });

  return (record: SvgRecord) => {
    requireElement('preview-title').textContent = record.title;
    previewBackground.value = globalBackground.value;
    previewCanvas.dataset.background = previewBackground.value;
    resetZoom();
    loadFrame(previewFrame, record.svg);
    previewDialog.showModal();
    previewCanvas.parentElement?.scrollTo(0, 0);
  };
};

const copySvg = async (svg: string, feedback: HTMLElement) => {
  try {
    await navigator.clipboard.writeText(svg);
    feedback.textContent = '已复制 SVG';
  } catch {
    const copyField = document.createElement('textarea');
    const sourceDialog = requireElement<HTMLDialogElement>('source-dialog');
    copyField.value = svg;
    copyField.style.cssText = 'position:fixed;left:-9999px;top:0';
    (sourceDialog.open ? sourceDialog : document.body).append(copyField);
    try {
      copyField.select();
      if (document.execCommand('copy')) {
        feedback.textContent = '已复制 SVG';
        return;
      }
    } catch {
      // Some browsers block both clipboard methods for local reports.
    } finally {
      copyField.remove();
    }
    feedback.textContent = '自动复制不可用，请在源码框内手动复制';
  }
};

const downloadSvg = (record: SvgRecord) => {
  const downloadLink = document.createElement('a');
  const svgUrl = URL.createObjectURL(new Blob([record.svg], { type: 'application/octet-stream' }));
  downloadLink.href = svgUrl;
  downloadLink.download = record.filename;
  downloadLink.click();
  window.setTimeout(() => URL.revokeObjectURL(svgUrl), 1000);
};

const bindSource = () => {
  const sourceDialog = requireElement<HTMLDialogElement>('source-dialog');
  const sourceText = requireElement<HTMLTextAreaElement>('source-text');
  const sourceFeedback = requireElement('source-feedback');
  let sourceSvg = '';
  requireElement('copy-source').addEventListener('click', () => { void copySvg(sourceSvg, sourceFeedback); });

  return (record: SvgRecord) => {
    requireElement('source-title').textContent = `${record.title} · SVG 源码`;
    sourceFeedback.textContent = '';
    sourceSvg = record.svg;
    sourceText.value = record.svg;
    sourceDialog.showModal();
  };
};

const bindCardActions = (groups: HTMLElement, records: SvgRecord[], globalBackground: HTMLSelectElement) => {
  const showPreview = bindPreview(globalBackground);
  const showSource = bindSource();
  groups.addEventListener('click', click => {
    if (!(click.target instanceof Element)) return;
    const actionButton = click.target.closest<HTMLButtonElement>('button[data-action]');
    const recordOwner = actionButton?.closest<HTMLElement>('[data-record]');
    if (!actionButton || !recordOwner) return;
    const record = records[Number(recordOwner.dataset.record)];
    if (!record) return;

    switch (actionButton.dataset.action) {
      case 'replay': loadFrame(recordOwner.querySelector('iframe'), record.svg); break;
      case 'preview': showPreview(record); break;
      case 'source': showSource(record); break;
      case 'copy': void copySvg(record.svg, requireElement('feedback')); break;
      case 'download': downloadSvg(record); break;
    }
  });
};

const bindControls = () => {
  const records: SvgRecord[] = JSON.parse(requireElement('svg-records').textContent ?? '[]');
  const groups = requireElement('groups');
  const viewMode = requireElement<HTMLSelectElement>('view-mode');
  const globalBackground = requireElement<HTMLSelectElement>('background-mode');
  const cards = groups.querySelectorAll<HTMLElement>('.card[data-record]');
  const replayCards = () => cards.forEach(card => {
    const record = records[Number(card.dataset.record)];
    if (record) loadFrame(card.querySelector('iframe'), record.svg);
  });

  viewMode.addEventListener('change', () => { groups.dataset.view = viewMode.value; });
  globalBackground.addEventListener('change', () => groups.querySelectorAll<HTMLElement>('.canvas[data-background]').forEach(canvas => {
    canvas.dataset.background = globalBackground.value;
  }));
  requireElement('replay-all').addEventListener('click', replayCards);
  bindCardActions(groups, records, globalBackground);
  replayCards();
};

const browserFunctions = { requireElement, createPlayback, loadFrame, bindZoom, bindPreview, copySvg, downloadSvg, bindSource, bindCardActions, bindControls };
const browserScript = Object.entries(browserFunctions).map(([name, implementation]) =>
  `const ${name} = ${implementation.toString()};`).join('\n');

export const renderHtml = (groups: Benchmark[]): string => {
  const records: SvgRecord[] = [];
  const register: RegisterSvg = (title, svg) => {
    const recordId = records.length;
    const name = title.replace(/[^\p{L}\p{N}._-]+/gu, '-').slice(0, 100);
    records.push({ title, filename: `${recordId + 1}-${name}.svg`, svg });
    return recordId;
  };
  const groupSections = groups.map(group => renderGroup(group, register)).join('');
  const recordsJson = JSON.stringify(records).replaceAll('<', '\\u003c');

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>鹈鹕骑自行车 · SVG 动画评测</title><style>${styles}</style></head><body><main>
    <header class="overview"><p class="eyebrow">SVG MOTION BENCHMARK</p><h1>鹈鹕骑自行车</h1><p>${groups.length} 组 · ${groups.reduce((sum, group) => sum + group.trials.length, 0)} 次试验</p></header>
    ${renderAnomalySummary(groups)}${renderGroupComparison(groups)}${toolbar}
    <div id="groups" data-view="comparison">${groupSections}</div></main>${dialogs}
    <script id="svg-records" type="application/json">${recordsJson}</script><script>${browserScript}\nconst nextPlayback = createPlayback();\nbindControls();</script></body></html>`;
};
