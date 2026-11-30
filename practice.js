import { mountHighlights } from './highlights.js?v=4';
import { studyTools, mountStudyTools, flushStudyNotes } from './study-ui.js?v=1';
import {
  SUBJECTS, answerLetter, esc, filterSubject, formatTime, loadBank, loadCatalog, QuizTimer,
  questionSource, reviewQuestion, explanationContent, subjectLabel, subjectOptions, sourcePageUrl,
} from './common.js?v=12';
import { mountSourcePages, unmountSourcePages, warmSourceLibrary } from './pdf-source.js?v=5';
import { downloadBackup } from './mistake-store.js?v=14';
import { mistakeStore } from './browser-store.js?v=14';
import './cloud-sync.js?v=15';
import { accuracy, createAttempt, summarizeAttempts, orderedPractice, historyMarkup } from './progress.js?v=16';

const app = document.getElementById('app');
const params = new URLSearchParams(location.search);
const fromMistakes = params.get('source') === 'mistakes';
let subject = params.get('subject') === 'all' || SUBJECTS.some(item => item.id === params.get('subject')) ? params.get('subject') : null;
let bank = [], count = 10, startPosition = 1, mode = 'natural', session = null, ticker = null;
let studyMode = 'exam', showTimer = true;
let historyLimit = 20;
let reviewing = false;
const practiceSource = fromMistakes ? 'mistakes' : 'bank';
let bankLoading = false, catalog = null, storeReady = false, preparing = false, startToken = 0;
const knownQuestions = new Map();
const historySubjectLoads = new Map();
let historyObserver = null;
const backupLink = '<a class="text-link" href="https://abcdwu-mbe-mistakes.fly.dev/">使用备用入口 →</a>';

// An unfinished practice belongs to this tab, not the cloud merge document.
// Reloads recover it; other devices/tabs keep independent practices.
const draftKey = `mbe-practice-draft-v1:${practiceSource}`;
let draftWarning = false;
function saveDraft() {
  if (!session || session.submitted) return;
  try {
    const { questions, rounds, answers, index, studyMode, flags, excluded, checked } = session;
    sessionStorage.setItem(draftKey, JSON.stringify({ version: 1, subject, mode, showTimer,
      questions, rounds, answers, index, studyMode, flags, excluded, checked, timer: session.timer.snapshot() }));
    draftWarning = false;
  } catch { draftWarning = true; }
}
function clearDraft() { try { sessionStorage.removeItem(draftKey); } catch { /* Optional recovery storage. */ } }
function restoreDraft() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(draftKey) || 'null');
    if (!draft || draft.version !== 1) return false;
    const n = draft.questions?.length;
    if (!n || n > 1803 || !Number.isInteger(draft.index) || draft.index < 0 || draft.index >= n
      || !['exam', 'tutor'].includes(draft.studyMode)
      || !draft.questions.every(q => typeof q.id === 'string' && typeof q.stem === 'string' && Array.isArray(q.choices) && q.choices.length === 4)
      || !['answers', 'flags', 'excluded', 'checked'].every(k => Array.isArray(draft[k]) && draft[k].length === n)
      || !draft.answers.every(a => a === null || Number.isInteger(a) && a >= 0 && a < 4)
      || !draft.flags.every(a => typeof a === 'boolean') || !draft.checked.every(a => typeof a === 'boolean')
      || !draft.excluded.every(a => Array.isArray(a) && a.every(v => Number.isInteger(v) && v >= 0 && v < 4))) return false;
    const timer = QuizTimer.restore(draft.timer);
    if (timer.stoppedAt !== null) return false;
    subject = draft.subject; mode = timer.mode; studyMode = draft.studyMode; showTimer = draft.showTimer !== false;
    session = { ...draft, timer, submitted: false };
    render(); ticker = setInterval(updateClock, 250); updateClock();
    return true;
  } catch { return false; }
}
function pauseQuiz() {
  if (!active() || !session.timer.pause()) return;
  showPauseOverlay();
}
function showPauseOverlay() {
  saveDraft(); updateClock();
  document.getSelection()?.removeAllRanges();
  const overlay = document.createElement('div');
  overlay.id = 'pause-overlay'; overlay.className = 'pause-overlay'; overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true'); overlay.setAttribute('aria-labelledby', 'pause-title');
  overlay.innerHTML = `<section class="card pause-card"><h2 id="pause-title">练习已暂停</h2><p>计时已停止，休息时间不计入答题用时。</p><p class="sub">本标签页刷新可恢复；其他设备独立练习。</p><p class="notice error" ${draftWarning ? '' : 'hidden'}>浏览器无法保存临时进度，请保留本页，刷新可能丢失本次练习。</p><button type="button" class="primary" id="resume-quiz">继续练习</button></section>`;
  document.body.append(overlay);
  document.querySelector('main').inert = true;
  document.body.classList.add('quiz-paused');
  overlay.querySelector('button').addEventListener('click', () => {
    if (!session?.timer.resume()) return;
    overlay.remove(); document.querySelector('main').inert = false;
    document.body.classList.remove('quiz-paused'); saveDraft(); updateClock();
    document.getElementById('pause-quiz').focus();
  });
  overlay.querySelector('button').focus();
}
// Capture guards also reject synthetic events and future keyboard shortcuts.
for (const type of ['click', 'keydown', 'pointerdown', 'pointerup', 'input', 'change', 'submit', 'touchstart']) {
  document.addEventListener(type, event => {
    if (!session?.timer.paused) return;
    if (event.target.closest?.('#resume-quiz')) {
      if (type === 'keydown' && event.key === 'Tab') event.preventDefault();
      return;
    }
    event.preventDefault(); event.stopImmediatePropagation();
    if (type === 'keydown') document.getElementById('resume-quiz')?.focus();
  }, true);
}

function cumulativeSummary() {
  if (!storeReady) return '<strong id="cumulative-rate">—</strong><p class="note">正在读取累计统计…</p>';
  try {
    const total = summarizeAttempts(mistakeStore.readAttempts());
    return `<strong id="cumulative-rate">${accuracy(total.correct, total.total)}</strong>
      <div>累计正确率<p class="note">累计答对 ${total.correct} / ${total.total} 题 · 已完成 ${total.sessions} 次练习</p>
      <p class="note">按累计答对数 ÷ 累计总题数计算，重复练习和未作答均计入。${total.sessions ? '' : '统计从本功能启用后的首次交卷开始。'}</p></div>`;
  } catch { return '<p class="notice error">累计统计暂时无法读取，请检查浏览器存储。</p>'; }
}

function updateCumulative() {
  const target = document.getElementById('cumulative-summary');
  if (target) target.innerHTML = cumulativeSummary();
}

function historySection(open = false) {
  let content = '<p class="sub">正在读取记录…</p>';
  try { if (storeReady) content = historyMarkup(mistakeStore.readAttempts(), historyLimit); }
  catch { content = '<p class="notice error">练习记录暂时无法读取，请检查浏览器存储。</p>'; }
  return `<section id="history-panel" class="card history-panel"><details ${open ? 'open' : ''}><summary>练习记录</summary>${content}</details></section>`;
}
function mountHistory() {
  historyObserver?.disconnect();
  app.querySelectorAll('[data-attempt-review]').forEach(button => button.addEventListener('click', () => showHistoryAttempt(button.dataset.attemptReview)));
  document.getElementById('history-more')?.addEventListener('click', () => {
    historyLimit += 20;
    const panel = document.getElementById('history-panel');
    panel.outerHTML = historySection(true); mountHistory();
  });
  const details = document.querySelector('#history-panel > details');
  if (!details) return;
  const observeQuestions = () => {
    historyObserver?.disconnect();
    if (!details.open) return;
    const targets = details.querySelectorAll('[data-inline-attempt]:not([data-loaded])');
    if (typeof IntersectionObserver !== 'function') { targets.forEach(loadInlineHistory); return; }
    historyObserver = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting) {
        historyObserver.unobserve(entry.target); loadInlineHistory(entry.target);
      }
    }, { rootMargin: '200px' });
    targets.forEach(target => historyObserver.observe(target));
  };
  details.addEventListener('toggle', observeQuestions);
  observeQuestions();
}

async function historyQuestions(attempt) {
  for (const key of new Set(attempt.details.questions.filter(record => !knownQuestions.has(record.id)).map(record => record.subject))) {
    if (!historySubjectLoads.has(key)) {
      const loading = loadBank(key).then(questions => {
        for (const question of questions) knownQuestions.set(question.id, question);
      }).finally(() => historySubjectLoads.delete(key));
      historySubjectLoads.set(key, loading);
    }
    await historySubjectLoads.get(key);
  }
  const questions = attempt.details.questions.map(record => knownQuestions.get(record.id));
  if (questions.some(question => !question)) throw new Error('部分题目暂时无法恢复，请稍后重试。');
  return questions;
}

async function loadInlineHistory(target) {
  if (!target.isConnected || target.dataset.loaded) return;
  target.dataset.loaded = 'loading';
  try {
    const attempt = mistakeStore.readAttempts().find(item => item.id === target.dataset.inlineAttempt);
    if (!attempt?.details) throw new Error('这条旧记录未保存题目明细，无法恢复。');
    const questions = await historyQuestions(attempt);
    if (!target.isConnected) return;
    target.innerHTML = questions.map((question, index) => {
      const record = attempt.details.questions[index];
      const source = question.source;
      const pages = Array.isArray(source?.questionPages) ? source.questionPages.filter(page => Number.isInteger(page) && page > 0) : [];
      const original = /^sources\/[a-z0-9-]+\.pdf$/.test(source?.pdfPath) && pages.length
        ? `<p class="history-source"><a class="text-link" href="${esc(sourcePageUrl(question))}" target="_blank" rel="noopener">题目原始 PDF · 第 ${pages.join('、')} 页（含图表） ↗</a></p>` : '';
      return `<article class="history-question" data-saved-question-id="${esc(question.id)}">
        <div class="history-question-label">第 ${index + 1} 题 · ${esc(subjectLabel(question.subject))}</div>
        <p class="history-stem">${esc(question.stem)}</p>
        <ol class="history-choices">${question.choices.map((choice, number) => {
          const letter = 'ABCD'[number];
          return `<li class="${letter === question.answer ? 'correct' : letter === record.selected ? 'wrong' : ''}"><span>${letter}.</span><span>${esc(choice)}</span></li>`;
        }).join('')}</ol>
        <p class="history-answer">当时作答：${record.selected ?? '未作答'} · 正确答案：${question.answer} · ${record.correct ? '回答正确' : '回答错误'}</p>
        ${original}
      </article>`;
    }).join('');
    target.dataset.loaded = 'true';
  } catch (error) {
    if (!target.isConnected) return;
    target.innerHTML = `<p class="notice error" role="alert">${esc(error.message || '题目暂时无法载入，请重试。')}</p><button type="button" class="secondary" data-inline-retry>重试载入题目</button>`;
    target.querySelector('[data-inline-retry]').addEventListener('click', () => {
      delete target.dataset.loaded; loadInlineHistory(target);
    });
  }
}

async function showHistoryAttempt(id) {
  if (!await flushStudyNotes(app, [...knownQuestions.values()])) return;
  const token = ++startToken;
  reviewing = true; preparing = false;
  clearInterval(ticker); session = null;
  unmountSourcePages(app);
  const back = '<button type="button" class="secondary" id="history-back">← 返回练习首页</button>';
  app.innerHTML = `${back}<p class="sub" role="status">正在恢复这次练习的题目…</p>`;
  document.getElementById('history-back').addEventListener('click', home);
  try {
    const attempt = mistakeStore.readAttempts().find(item => item.id === id);
    if (!attempt?.details) throw new Error('这条旧记录未保存题目明细，无法恢复。');
    const questions = await historyQuestions(attempt);
    if (token !== startToken) return;
    const wrong = attempt.details.questions.filter(record => !record.correct).map(record => record.number).join('、') || '—';
    app.innerHTML = `${back}<div class="eyebrow spaced">Practice history</div><h1>历史练习。</h1>
      <p class="sub">${esc(new Date(attempt.completedAt).toLocaleString('zh-CN', { hour12: false }))}<br>
        ${attempt.total} 题 · 用时 ${formatTime(attempt.details.durationSeconds)} · 正确率 ${accuracy(attempt.correct, attempt.total)}</p>
      <p class="notice">错题题号：${wrong}<br>可以反复回看，不会再次计分，也不消耗本轮题目。</p>
      ${questions.map((question, index) => {
        const record = attempt.details.questions[index];
        return `<section class="card result"><div class="result-title">第 ${index + 1} 题 <span class="result-state">${record.correct ? '回答正确' : record.selected === null ? '未作答' : '回答错误'}</span></div>
          <p class="subject-tag">${esc(subjectLabel(question.subject))}${record.flagged ? ' · ⚑ 当时已标记' : ''}</p>${record.excluded?.length ? `<p class="note">当时排除：${record.excluded.map(index => 'ABCD'[index]).join('、')}</p>` : ''}${reviewQuestion(question, record.selected)}${studyTools(question)}</section>`;
      }).join('')}`;
    document.getElementById('history-back').addEventListener('click', async () => { if (await flushStudyNotes(app, questions)) home(); });
    mountHighlights(app); mountSourcePages(app); mountStudyTools(app, questions); window.scrollTo(0, 0);
  } catch (error) {
    if (token !== startToken) return;
    app.innerHTML = `${back}<p class="notice error" role="alert">${esc(error.message || '暂时无法恢复题目，请重试。')}</p><button type="button" class="primary" id="history-retry">重试打开记录</button>`;
    document.getElementById('history-back').addEventListener('click', home);
    document.getElementById('history-retry').addEventListener('click', () => showHistoryAttempt(id));
  }
}

function availableQuestions() {
  const questions = fromMistakes ? mistakeStore.read().map(entry => entry.question) : bank;
  return filterSubject(questions, subject);
}

function home() {
  clearDraft();
  document.body.classList.remove('exam-session');
  reviewing = false;
  startToken++; preparing = false;
  unmountSourcePages(app);
  clearInterval(ticker);
  session = null;
  let questions = [], storageError = false;
  try { questions = fromMistakes ? mistakeStore.read().map(entry => entry.question) : bank; }
  catch { storageError = true; }
  let attempts = [];
  try { if (storeReady) attempts = mistakeStore.readAttempts(); } catch { storageError = true; }
  const counts = !fromMistakes && catalog ? Object.fromEntries(Object.entries(catalog.subjects).map(([key, item]) => [key, item.count])) : null;
  if (subject === null) subject = fromMistakes ? 'all' : SUBJECTS.find(item => counts?.[item.id] > 0)?.id || 'all';
  const available = counts ? (subject === 'all' ? catalog.total : counts[subject]) : filterSubject(questions, subject).length;
  const remaining = Math.max(0, available - (startPosition - 1));
  const actualCount = Math.min(count, remaining);
  const roundMessage = `共 ${available} 道题 · 按 PDF 原题号倒序 · 做过的题目也可再次练习。`;
  app.innerHTML = `<div class="eyebrow">${fromMistakes ? 'Review & grow' : 'A little progress, every day'}</div>
    <h1>${fromMistakes ? '重温错题，<br>巩固理解。' : '专注练习，<br>从容备考。'}</h1>
    <p class="sub">按原 PDF 题号倒序练习，交卷后查看完整解析。<br>错题会自动收录到独立错题本。</p>
    ${fromMistakes ? '<p><a href="index.html" class="text-link">← 切换到完整题库</a></p>' : ''}
    ${storageError ? '<p class="notice error" role="alert">错题本无法读取，请检查浏览器存储权限。</p>' : ''}
    <section class="card accuracy-summary" id="cumulative-summary" aria-label="累计统计">${cumulativeSummary()}</section>
    ${storageError ? '' : historySection()}
    <section class="card setup">
      <label class="label" for="subject">选择科目</label>
      <select id="subject">${subjectOptions(subject, questions, counts)}</select>
      ${!fromMistakes ? '<p class="note">按科目练习准备更快；混合练习首次需准备全部科目。</p>' : ''}
      <p class="notice round-progress" id="round-progress">${roundMessage}</p>
       <label class="label spaced" for="start-position">从倒序第几题开始？</label>
       <input id="start-position" type="number" min="1" max="${Math.max(1, available)}" step="1" inputmode="numeric" value="${startPosition}">
       <p class="note">默认第 1 题为原 PDF 最高题号。做完前 10 题后，可将这里改为 11 继续核对。</p>
      <div class="label spaced" id="count-label">这次想做多少题？</div>
      <div class="counts" role="group" aria-labelledby="count-label">${[5, 10, 15, 20].map(number => `
        <button class="count ${number === count ? 'active' : ''}" data-count="${number}" aria-pressed="${number === count}">${number} 题</button>`).join('')}</div>
      <label class="label spaced" for="question-count">自定义题数</label>
      <input id="question-count" type="number" min="1" step="1" inputmode="numeric" value="${count}" aria-describedby="count-error count-note">
      <p id="count-error" class="notice error" role="alert" hidden>请输入大于 0 的整数。</p>
      <label class="label spaced" for="study-mode">答题模式</label>
      <select id="study-mode"><option value="exam" ${studyMode === 'exam' ? 'selected' : ''}>考试模式 · 整组交卷后查看解析</option><option value="tutor" ${studyMode === 'tutor' ? 'selected' : ''}>导师模式 · 提交单题后立即查看解析</option></select>
      <p class="note">导师模式提交单题后锁定答案；整组交卷时统一记录成绩与本轮进度。</p>
      <label class="label spaced" for="timer-mode">计时方式</label>
      <select id="timer-mode" ${studyMode === 'tutor' ? 'disabled' : ''}>
        <option value="natural" ${mode === 'natural' ? 'selected' : ''}>自然计时 · 从 00:00 开始</option>
        <option value="countdown" ${mode === 'countdown' ? 'selected' : ''}>倒计时 · 每题 1.8 分钟</option>
      </select>
      <p class="sub timing-hint">${mode === 'countdown'
        ? `${actualCount} 题 × 1.8 分钟 = ${formatTime(actualCount * 108)}，时间到自动交卷。`
        : '记录本次练习的用时，没有时间限制。'}</p>
      <p id="count-note" class="notice" ${remaining && remaining < count ? '' : 'hidden'}>从起始位置到末尾还有 ${remaining} 道题，本次最多练习 ${remaining} 题。</p>
      <button class="primary" id="start" ${!remaining || !storeReady || storageError ? 'disabled' : ''}>开始${fromMistakes ? '错题' : ''}练习　→</button>
      <p class="notice error" id="bank-status" role="alert" hidden></p>
      <p class="note">所有题目始终可重复练习，不因历史作答跳过；交卷后照常保存成绩、错题。</p>
      <p class="note">${available ? `原题号倒序 · 当前科目共 ${available} 道题` : fromMistakes ? '当前科目暂无错题，完成练习后会自动收录。' : '当前科目暂无题目。'}</p>
    </section>
    <p class="foot">八科分开练习：民事诉讼法、宪法、合同法、刑法、刑事诉讼法、证据法、不动产法、侵权法。<br>错题在本机自动保存；登录云同步后可跨设备查看。清理浏览器前请确认同步完成。</p>`;
  document.getElementById('subject').addEventListener('change', event => { subject = event.target.value; startPosition = 1; home(); });
  document.getElementById('study-mode').addEventListener('change', event => { studyMode = event.target.value; mode = studyMode === 'tutor' ? 'natural' : 'countdown'; home(); });
  document.getElementById('timer-mode').addEventListener('change', event => { mode = event.target.value; home(); });
  app.querySelectorAll('[data-count]').forEach(button => button.addEventListener('click', () => {
    count = Number(button.dataset.count); home();
  }));
  const startInput = document.getElementById('start-position');
  startInput.addEventListener('change', () => {
    const value = Number(startInput.value), valid = startInput.value.trim() !== '' && Number.isSafeInteger(value) && value >= 1 && value <= available;
    startInput.setCustomValidity(valid ? '' : `请输入 1 至 ${available} 之间的整数。`);
    if (!valid) { startInput.reportValidity(); return; }
    startPosition = value; home();
  });
  const customCount = document.getElementById('question-count');
  customCount.addEventListener('input', () => {
    const value = Number(customCount.value), valid = customCount.value.trim() !== '' && Number.isSafeInteger(value) && value > 0;
    customCount.setCustomValidity(valid ? '' : '请输入大于 0 的整数。');
    document.getElementById('count-error').hidden = valid;
    document.getElementById('start').disabled = !valid || !remaining || !storeReady || storageError;
    if (!valid) return;
    count = value;
    app.querySelectorAll('[data-count]').forEach(button => {
      const selected = Number(button.dataset.count) === count;
      button.classList.toggle('active', selected); button.setAttribute('aria-pressed', String(selected));
    });
    const actual = Math.min(count, remaining);
    app.querySelector('.timing-hint').textContent = mode === 'countdown'
      ? `${actual} 题 × 1.8 分钟 = ${formatTime(actual * 108)}，时间到自动交卷。` : '记录本次练习的用时，没有时间限制。';
    document.getElementById('count-note').hidden = !remaining || count <= remaining;
  });
  document.getElementById('start').addEventListener('click', start);
  mountHistory();
}

async function start() {
  const requestedCount = document.getElementById('question-count');
  if (requestedCount && (!requestedCount.value.trim() || !Number.isSafeInteger(Number(requestedCount.value)) || Number(requestedCount.value) < 1)) {
    requestedCount.setCustomValidity('请输入大于 0 的整数。'); requestedCount.reportValidity(); return;
  }
  if (requestedCount) count = Number(requestedCount.value);
  const positionInput = document.getElementById('start-position');
  const position = Number(positionInput.value);
  if (positionInput.value.trim() === '' || !Number.isSafeInteger(position) || position < 1 || position > Number(positionInput.max)) {
    positionInput.setCustomValidity('请输入有效的起始位置。'); positionInput.reportValidity(); return;
  }
  startPosition = position;
  const token = ++startToken;
  const selectedSubject = subject;
  const button = document.getElementById('start');
  preparing = true; button.disabled = true; button.textContent = '正在准备本次题目…';
  let questions, roundSelection;
  try {
    await mistakeStore.ready;
    if (token !== startToken) return;
    if (!fromMistakes) {
      const downloaded = await loadBank(selectedSubject);
      if (token !== startToken) return;
      for (const question of downloaded) knownQuestions.set(question.id, question);
      bank = [...knownQuestions.values()];
      mistakeStore.refreshQuestions(bank).catch(() => {});
    } else {
      await mistakeStore.ready;
      const old = availableQuestions().filter(question => !question.source);
      if (old.length) {
        for (const key of new Set(old.map(question => question.subject))) {
          for (const question of await loadBank(key)) knownQuestions.set(question.id, question);
        }
        await mistakeStore.refreshQuestions([...knownQuestions.values()]);
      }
    }
    if (token !== startToken) return;
    questions = orderedPractice(availableQuestions(), startPosition, count);
    // Preserve stored attempt schema without using history to remove questions.
    roundSelection = { rounds: Object.fromEntries([...new Set(questions.map(question => question.subject))].map(key => [key, 1])) };
  } catch (error) {
    if (token === startToken) {
      const status = document.getElementById('bank-status');
      status.hidden = false; status.innerHTML = `${esc(error.message || '本次题目未能准备完成，请重试。')}<br>${backupLink}`;
      button.disabled = false; button.textContent = '重试准备题目'; preparing = false;
    }
    return;
  }
  preparing = false;
  if (!questions.length) { home(); return; }
  clearInterval(ticker);
  session = {
    questions, rounds: roundSelection.rounds, answers: Array(questions.length).fill(null), index: 0,
    timer: new QuizTimer(mode, questions.length), submitted: false,
    studyMode, flags: questions.map(() => false), excluded: questions.map(() => []), checked: questions.map(() => false),
  };
  render();
  ticker = setInterval(updateClock, 250);
  setTimeout(() => { if (session && !session.submitted) warmSourceLibrary(); }, 1500);
  window.scrollTo(0, 0);
}

function updateClock() {
  if (!session || session.submitted) return;
  if (!session.timer.paused && session.timer.expired) { submitQuiz(true); return; }
  const clock = document.getElementById('clock');
  if (clock) {
    clock.textContent = formatTime(session.timer.displaySeconds);
    clock.parentElement.classList.toggle('urgent', mode === 'countdown' && session.timer.displaySeconds <= 60);
  }
}

function active() {
  if (!session || session.submitted || session.submitting || session.timer.paused) return false;
  if (session.timer.expired) { submitQuiz(true); return false; }
  return true;
}

function navigatorMarkup() {
  return `<aside class="exam-sidebar" aria-label="题目导航"><div class="navigator-heading"><h2>题目导航</h2><span id="grid-progress"></span><button type="button" class="link mobile-navigator" id="close-navigator">收起</button></div>
    <div class="navigator-legend"><span><i class="legend-dot answered"></i>已答</span><span><i class="legend-dot"></i>未答</span><span><b class="flag-symbol">⚑</b>已标记</span></div>
    <div class="question-grid" role="group" aria-label="点击题号跳转">${session.questions.map((question, index) => `<button type="button" data-jump="${index}"><span>${index + 1}</span><b class="grid-flag" aria-hidden="true">⚑</b></button>`).join('')}</div>
    <p class="note">点击题号可随时跳转。排除线只辅助判断，不代表最终作答。</p><a class="text-link" href="notebook.html" target="_blank" rel="noopener">笔记与闪卡 ↗</a>
    <button type="button" class="secondary end-test" id="end-test">结束并交卷</button></aside>`;
}
function updateNavigation() {
  const { answers, flags, index } = session;
  app.querySelectorAll('[data-jump]').forEach(button => {
    const number = Number(button.dataset.jump), answered = answers[number] !== null;
    button.classList.toggle('answered', answered); button.classList.toggle('flagged', flags[number]);
    button.classList.toggle('current', number === index); button.setAttribute('aria-current', number === index ? 'step' : 'false');
    button.setAttribute('aria-label', `第 ${number + 1} 题，${answered ? '已答' : '未答'}${flags[number] ? '，已标记' : ''}`);
  });
  document.getElementById('grid-progress').textContent = `${answers.filter(answer => answer !== null).length} / ${answers.length}`;
  document.getElementById('answered-count').textContent = `已作答 ${answers.filter(answer => answer !== null).length} / ${answers.length} 题 · 标记 ${flags.filter(Boolean).length} 题`;
  const flag = document.getElementById('flag-question'); flag.classList.toggle('flagged', flags[index]); flag.setAttribute('aria-pressed', String(flags[index]));
  flag.innerHTML = `<span aria-hidden="true">⚑</span> ${flags[index] ? '已标记' : '标记本题'}`;
  document.getElementById('check-answer')?.toggleAttribute('disabled', answers[index] === null);
  saveDraft();
}
async function navigate(index) {
  if (!active()) return;
  if (!await flushStudyNotes(app, session.questions)) return;
  if (!active()) return;
  session.index = index; render(); window.scrollTo(0, 0);
}
function render() {
  unmountSourcePages(app); document.body.classList.add('exam-session');
  const { questions, answers, index, timer, checked, excluded } = session;
  const question = questions[index], revealed = session.studyMode === 'tutor' && checked[index];
  app.innerHTML = `<div class="exam-toolbar meta quiz-meta"><div class="exam-context"><button class="link" id="exit">← 退出练习</button><span class="mode-badge">${session.studyMode === 'tutor' ? 'Tutor · 导师模式' : 'Exam · 考试模式'}</span></div>
      <div class="exam-clock"><button type="button" class="link mobile-navigator" id="toggle-navigator" aria-expanded="false">题号导航</button><span class="timer" role="timer" aria-label="${mode === 'countdown' ? '剩余时间' : '已用时间'}" ${showTimer ? '' : 'hidden'}>${mode === 'countdown' ? '剩余' : '用时'} <strong id="clock">${formatTime(timer.displaySeconds)}</strong></span><button type="button" class="secondary pause-button" id="pause-quiz">暂停</button><button type="button" class="link" id="toggle-timer" aria-pressed="${showTimer}">${showTimer ? '隐藏计时' : '显示计时'}</button><span>${index + 1} / ${questions.length}</span></div></div>
    <div class="exam-layout"><div class="exam-main"><div class="exam-question-heading"><div><div class="eyebrow">Question ${String(index + 1).padStart(2, '0')}</div><p class="subject-tag">${esc(subjectLabel(question.subject))}</p></div><button type="button" class="flag-button" id="flag-question" aria-pressed="false"></button></div>
    <section class="card exam-question"><h2 class="sr-only">选择最佳答案</h2><div class="question" data-question-id="${esc(question.id)}">${esc(question.stem)}</div>
      <div class="options">${question.choices.map((choice, number) => {
        const letter = 'ABCD'[number], correct = revealed && question.answer === letter, wrong = revealed && answers[index] === number && !correct;
        return `<div class="option-row ${excluded[index].includes(number) ? 'eliminated' : ''}"><button type="button" class="option ${answers[index] === number ? 'selected' : ''} ${correct ? 'correct' : wrong ? 'wrong' : ''}" data-choice="${number}" aria-pressed="${answers[index] === number}" ${revealed ? 'disabled' : ''}>
          <span class="letter">${letter}</span><span class="choice-text" data-question-id="${esc(question.id + ':choice-' + letter)}">${esc(choice)}</span>${revealed ? `<b class="choice-verdict">${correct ? '✓ 正确答案' : wrong ? '✕ 你的答案' : ''}</b>` : ''}</button>
          <button type="button" class="exclude-choice" data-exclude="${number}" aria-label="${excluded[index].includes(number) ? '恢复' : '排除'}选项 ${letter}" aria-pressed="${excluded[index].includes(number)}" ${revealed ? 'disabled' : ''}><span aria-hidden="true">${excluded[index].includes(number) ? '↶' : 'S̶'}</span></button></div>`;
      }).join('')}</div>${questionSource(question)}</section>
    ${session.studyMode === 'tutor' ? revealed ? `<section class="card tutor-feedback" role="region" aria-label="本题解析"><div class="feedback-verdict ${answers[index] !== 'ABCD'.indexOf(question.answer) ? 'incorrect' : ''}">${answers[index] === 'ABCD'.indexOf(question.answer) ? '✓ 回答正确' : '✕ 回答错误'}<span>正确答案 ${question.answer}</span></div>${explanationContent(question)}${studyTools(question)}</section>` : '<button type="button" class="primary check-answer" id="check-answer">提交本题并查看解析</button>' : ''}
    <div class="nav exam-nav">${index ? '<button class="secondary" id="previous">上一题</button>' : '<span></span>'}${index < questions.length - 1 ? '<button class="primary" id="next">下一题　→</button>' : '<button class="primary" id="submit">交卷并查看解析</button>'}</div>
    <p class="note" id="answered-count"></p></div>${navigatorMarkup()}</div>`;
  document.getElementById('pause-quiz').addEventListener('click', pauseQuiz);
  document.getElementById('exit').addEventListener('click', async () => {
    if (!active()) return;
    if (confirm('返回首页将结束本次练习，本次答案不会保存。确定吗？') && await flushStudyNotes(app, questions) && active()) home(); else updateClock();
  });
  document.getElementById('toggle-timer').addEventListener('click', () => {
    showTimer = !showTimer; app.querySelector('[role="timer"]').hidden = !showTimer;
    const button = document.getElementById('toggle-timer'); button.textContent = showTimer ? '隐藏计时' : '显示计时'; button.setAttribute('aria-pressed', String(showTimer));
  });
  for (const id of ['toggle-navigator', 'close-navigator']) document.getElementById(id).addEventListener('click', () => {
    const open = app.querySelector('.exam-sidebar').classList.toggle('mobile-open'); document.getElementById('toggle-navigator').setAttribute('aria-expanded', String(open));
  });
  document.getElementById('flag-question').addEventListener('click', () => { if (active()) { session.flags[index] = !session.flags[index]; updateNavigation(); } });
  app.querySelectorAll('[data-jump]').forEach(button => button.addEventListener('click', () => navigate(Number(button.dataset.jump))));
  app.querySelectorAll('[data-choice]').forEach(button => button.addEventListener('click', () => {
    const selection = document.getSelection();
    if (selection && !selection.isCollapsed && button.contains(selection.anchorNode)) return;
    if (!active() || session.checked[index]) return;
    const number = Number(button.dataset.choice); if (session.excluded[index].includes(number)) return;
    session.answers[index] = number;
    app.querySelectorAll('[data-choice]').forEach(option => { const selected = Number(option.dataset.choice) === number; option.classList.toggle('selected', selected); option.setAttribute('aria-pressed', String(selected)); });
    updateNavigation();
  }));
  app.querySelectorAll('[data-exclude]').forEach(button => button.addEventListener('click', () => {
    if (!active() || session.checked[index]) return;
    const number = Number(button.dataset.exclude), old = session.excluded[index];
    session.excluded[index] = old.includes(number) ? old.filter(value => value !== number) : [...old, number];
    const removed = session.excluded[index].includes(number), row = button.closest('.option-row'); row.classList.toggle('eliminated', removed);
    if (removed && answers[index] === number) { answers[index] = null; row.querySelector('[data-choice]').classList.remove('selected'); row.querySelector('[data-choice]').setAttribute('aria-pressed', 'false'); }
    button.setAttribute('aria-pressed', String(removed)); button.setAttribute('aria-label', `${removed ? '恢复' : '排除'}选项 ${'ABCD'[number]}`); button.firstElementChild.textContent = removed ? '↶' : 'S̶'; updateNavigation();
  }));
  for (const [id, direction] of [['previous', -1], ['next', 1]]) document.getElementById(id)?.addEventListener('click', () => navigate(index + direction));
  document.getElementById('check-answer')?.addEventListener('click', () => {
    if (!active() || answers[index] === null || session.checked[index]) return;
    session.checked[index] = true; render();
  });
  document.getElementById('submit')?.addEventListener('click', () => submitQuiz());
  document.getElementById('end-test').addEventListener('click', () => submitQuiz());
  updateNavigation(); mountHighlights(app); mountSourcePages(app); mountStudyTools(app, [question]);
}

async function submitQuiz(automatic = false) {
  if (!session || session.submitted || session.submitting || session.timer.paused) return;
  automatic = automatic || session.timer.expired;
  const missing = session.answers.filter(answer => answer === null).length;
  if (!automatic && missing && !confirm(`还有 ${missing} 题未作答，将按错误计分并收录到错题本。确定交卷吗？`)) {
    updateClock(); return;
  }
  automatic = automatic || session.timer.expired;
  session.submitting = true;
  if (!await flushStudyNotes(app, session.questions)) { session.submitting = false; return; }
  automatic = automatic || session.timer.expired;
  session.submitted = true;
  clearDraft();
  session.timer.stop();
  const elapsed = automatic ? session.timer.limitMs : session.timer.elapsedMs;
  session.attempt = createAttempt(session.questions, session.answers, crypto.randomUUID(), new Date().toISOString(), {
    startedAt: new Date(session.timer.startedAt).toISOString(), durationSeconds: Math.floor(elapsed / 1000),
    source: practiceSource, rounds: session.rounds, timerMode: mode,
    studyMode: session.studyMode, flags: session.flags, excluded: session.excluded,
  });
  clearInterval(ticker);
  let saved;
  unmountSourcePages(app);
  app.innerHTML = '<p class="sub" role="status">正在保存本次练习…</p>';
  try { saved = await mistakeStore.recordSession(session.questions, session.answers, session.attempt); }
  catch { saved = null; }
  results(automatic, saved);
}

function results(automatic, saved) {
  document.body.classList.remove('exam-session');
  unmountSourcePages(app);
  const { questions, answers, timer } = session;
  const score = questions.filter((question, index) => answerLetter(answers[index]) === question.answer).length;
  const elapsed = automatic ? timer.limitMs : timer.elapsedMs;
  app.innerHTML = `<div class="eyebrow">Practice complete</div>
    <div class="results-head"><div><h1>练习完成。</h1><p class="sub">${automatic ? '倒计时已结束，已自动交卷。' : '回顾每一道题，让理解更扎实。'}<br>
      ${mode === 'countdown' ? '倒计时' : '自然计时'} · 本次用时 ${formatTime(elapsed / 1000)}</p></div>
      <div class="score"><span id="session-rate">${accuracy(score, questions.length)}</span><span class="score-caption">本次正确率 · ${score} / ${questions.length}</span></div>
    </div>
    <section class="card accuracy-summary" id="cumulative-summary" aria-label="累计统计">${cumulativeSummary()}</section>
    <p class="notice ${saved === null ? 'error' : ''}" role="status">${saved === null
      ? '错题和本次成绩保存失败，本次尚未计入累计。请保留本页，检查浏览器存储后点击重试。'
      : saved ? `${saved} 道错题已自动记录；重复错题已累计次数。` : '本次全部答对，没有新增错题。'}</p>
    ${saved === null ? '<button class="secondary" id="retry-save">重试保存错题</button>' : ''}
    ${saved === null ? '<button class="secondary" id="save-backup">下载本次错题备份</button>' : ''}
    ${historySection(true)}
    <p><a class="text-link" href="mistakes.html">打开独立错题本 →</a></p>
    <div class="report-toolbar"><label for="report-filter">回顾范围</label><select id="report-filter"><option value="all">全部题目</option><option value="wrong">只看错题</option><option value="flagged">只看标记题</option></select><a class="text-link" href="notebook.html">笔记与闪卡 →</a></div><p class="note" id="report-count" role="status"></p>
    ${questions.map((question, index) => {
      const selected = answerLetter(answers[index]);
      const correct = selected === question.answer;
      return `<section class="card result" data-result-index="${index}" data-wrong="${!correct}" data-flagged="${session.flags[index]}">
        <div class="result-title"><span class="mark ${correct ? '' : 'bad'}">${correct ? '✓' : '✕'}</span>第 ${index + 1} 题
          <span class="result-state">${correct ? '回答正确' : selected === null ? '未作答' : '回答错误'}</span></div>
        <p class="subject-tag">${esc(subjectLabel(question.subject))}${session.flags[index] ? ' · ⚑ 已标记' : ''}</p>
        ${reviewQuestion(question, selected)}${studyTools(question)}</section>`;
    }).join('')}
    <button class="primary" id="again">再练一组</button>
    <p class="foot">解析来自所提供的 PDF；答案依据原文选项说明匹配。建议对疑义题目核对原始材料。</p>`;
  document.getElementById('report-filter').addEventListener('change', event => {
    let visible = 0; for (const result of app.querySelectorAll('[data-result-index]')) { result.hidden = event.target.value === 'wrong' ? result.dataset.wrong !== 'true' : event.target.value === 'flagged' ? result.dataset.flagged !== 'true' : false; if (!result.hidden) visible++; }
    document.getElementById('report-count').textContent = `显示 ${visible} / ${questions.length} 题`;
  });
  document.getElementById('again').addEventListener('click', async () => { if (await flushStudyNotes(app, questions)) { home(); window.scrollTo(0, 0); } });
  document.getElementById('retry-save')?.addEventListener('click', async event => {
    event.target.disabled = true;
    let retried;
    try { retried = await mistakeStore.recordSession(questions, answers, session.attempt); }
    catch { retried = null; }
    results(automatic, retried);
  });
  document.getElementById('save-backup')?.addEventListener('click', () => {
    const timestamp = new Date().toISOString();
    const entries = questions.flatMap((question, index) => answerLetter(answers[index]) === question.answer ? [] : [{
      question, lastAnswer: answerLetter(answers[index]), wrongCount: 1,
      firstWrongAt: timestamp, lastWrongAt: timestamp,
    }]);
    let highlights = [];
    try { highlights = mistakeStore.readHighlights(); } catch { /* Still allow the current unsaved attempt to be backed up. */ }
    downloadBackup(entries, [session.attempt], highlights, mistakeStore.readStudy());
  });
  mountHistory();
  mountHighlights(app);
  mountSourcePages(app);
  mountStudyTools(app, questions);
  window.scrollTo(0, 0);
}

document.addEventListener('visibilitychange', () => { saveDraft(); if (!document.hidden) updateClock(); });
window.addEventListener('pagehide', saveDraft);
window.addEventListener('pageshow', () => { if (session) updateClock(); });
window.addEventListener('beforeunload', event => {
  if (session && !session.submitted) { event.preventDefault(); event.returnValue = ''; }
});

function dataChanged() { if (reviewing) return; if (session || preparing) updateCumulative(); else if (catalog || fromMistakes && storeReady) home(); }
window.addEventListener('mbe:cloud-synced', dataChanged);
window.addEventListener('mbe:local-refreshed', dataChanged);
mistakeStore.ready.then(() => { storeReady = true; if (catalog || fromMistakes) { if (session || preparing) updateCumulative(); else home(); } });
async function loadPracticeBank() {
  if (bankLoading) return;
  bankLoading = true;
  app.innerHTML = `<p class="sub" role="status">正在读取科目清单…</p><p class="note">长时间无法打开？${backupLink}</p>`;
  try {
    if (fromMistakes) await mistakeStore.ready;
    else catalog = await loadCatalog({ refresh: true });
    if (restoreDraft()) { if (session.timer.paused) showPauseOverlay(); } else home();
  } catch (error) {
    app.innerHTML = `<p class="notice error" role="alert">${esc(error.message || '科目清单暂时无法载入，请重试。')}</p><button class="primary" id="retry-bank">重新载入科目清单</button><p>${backupLink}</p>`;
    document.getElementById('retry-bank').addEventListener('click', loadPracticeBank);
  } finally { bankLoading = false; }
}
window.addEventListener('online', () => {
  if (!catalog && !fromMistakes) loadPracticeBank();
  else if (!session && !preparing && document.getElementById('bank-status')?.hidden === false) start();
});
loadPracticeBank();
