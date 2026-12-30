// ==UserScript==
// @name         学习通作业题库记录器（TXT）
// @namespace    local.chaoxing.question-bank
// @version      1.3.2
// @description  在学习通作业/考试页面自动记录题干与选项，按题干去重并累积成题库。选择一个文件夹后，每个作业/考试可新建并命名一个题库 TXT，也支持选择题库继续加题或结束记录；错题订正为独立标签页。只读采集，不自动作答。
// @author       ETRFobox
// @match        *://chaoxing.com/*
// @match        *://*.chaoxing.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /* 基础环境                                                           */
  /* ------------------------------------------------------------------ */

  const PAGE_WINDOW = (typeof unsafeWindow !== 'undefined' && unsafeWindow) || window;
  const IS_TOP = (() => {
    try {
      return window.top === window.self;
    } catch (error) {
      return false;
    }
  })();

  const HAS_GM = typeof GM_getValue === 'function' && typeof GM_setValue === 'function';
  const BANK_KEY = 'cxqb.bank.v1';
  const SETTINGS_KEY = 'cxqb.settings.v1';
  const SESSION_KEY = 'cxqb.session.v1';
  const UI_HOST_ID = 'cxqb-question-bank-root';
  const SCAN_MESSAGE = '__cxqb_scan_v1__';
  const QUESTIONS_MESSAGE = '__cxqb_questions_v1__';
  const QUESTIONS_ACK = '__cxqb_questions_ack_v1__';
  const FRAME_REMOVED = '__cxqb_frame_removed_v1__';
  const FRAME_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  const DEFAULT_SETTINGS = {
    autoCapture: true,
    autoWrite: true,
    folderOrigin: '',
    folderName: ''
  };
  const DEFAULT_SESSION = {
    currentFile: '',
    currentKey: '',
    manualContinue: false,
    dismissedKey: ''
  };
  const TYPE_FALLBACK = '其他';
  const MAX_STEM_LENGTH = 12000;
  const MAX_UPLOAD_ATTEMPTS = 4;
  const UPLOAD_RETRY_MS = 900;

  const DIRECTORY_PICKER = (() => {
    for (const currentWindow of [PAGE_WINDOW, window]) {
      if (currentWindow && typeof currentWindow.showDirectoryPicker === 'function') {
        return currentWindow.showDirectoryPicker.bind(currentWindow);
      }
    }
    return null;
  })();
  const HAS_FILE_SYSTEM_ACCESS = Boolean(DIRECTORY_PICKER);
  const IDB_FACTORY =
    (PAGE_WINDOW && PAGE_WINDOW.indexedDB) ||
    (typeof indexedDB !== 'undefined' ? indexedDB : null);

  /* ------------------------------------------------------------------ */
  /* 存储                                                               */
  /* ------------------------------------------------------------------ */

  const store = {
    get(key, fallback) {
      try {
        if (HAS_GM) {
          const value = GM_getValue(key, undefined);
          return value === undefined ? fallback : value;
        }
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (error) {
        console.warn('[学习通题库] 读取本地存储失败', error);
        return fallback;
      }
    },
    set(key, value) {
      try {
        if (HAS_GM) {
          GM_setValue(key, value);
        } else {
          localStorage.setItem(key, JSON.stringify(value));
        }
        return true;
      } catch (error) {
        console.warn('[学习通题库] 写入本地存储失败', error);
        return false;
      }
    }
  };

  function readSettings() {
    const saved = store.get(SETTINGS_KEY, {});
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return { ...DEFAULT_SETTINGS };
    }
    return { ...DEFAULT_SETTINGS, ...saved };
  }

  function writeSettings(nextSettings) {
    store.set(SETTINGS_KEY, nextSettings);
  }

  function readSession() {
    const saved = store.get(SESSION_KEY, {});
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      return { ...DEFAULT_SESSION };
    }
    const sessionValue = {
      ...DEFAULT_SESSION,
      ...saved
    };
    sessionValue.currentFile = typeof sessionValue.currentFile === 'string'
      ? sessionValue.currentFile
      : '';
    sessionValue.currentKey = typeof sessionValue.currentKey === 'string'
      ? sessionValue.currentKey
      : '';
    sessionValue.dismissedKey = typeof sessionValue.dismissedKey === 'string'
      ? sessionValue.dismissedKey
      : '';
    sessionValue.manualContinue = Boolean(sessionValue.manualContinue);
    return sessionValue;
  }

  function writeSession() {
    store.set(SESSION_KEY, session);
  }

  function makeEmptyBank() {
    return { version: 1, updatedAt: 0, questions: [] };
  }

  function readBank() {
    const raw = store.get(BANK_KEY, null);
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.questions)) {
      return makeEmptyBank();
    }
    const questions = raw.questions.filter(
      (item) =>
        item &&
        typeof item === 'object' &&
        typeof item.id === 'string' &&
        typeof item.stem === 'string' &&
        item.stem.trim().length > 0
    );
    return {
      version: 1,
      updatedAt: Number(raw.updatedAt) || 0,
      questions
    };
  }

  let settings = readSettings();
  let session = readSession();

  /* ------------------------------------------------------------------ */
  /* 文本工具                                                           */
  /* ------------------------------------------------------------------ */

  function normalizeSpaces(value) {
    return String(value === null || value === undefined ? '' : value)
      .replace(/\u00a0/g, ' ')
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060\ufeff]/g, '')
      .replace(/[ \t\f\v\u3000]+/g, ' ');
  }

  function oneLine(value) {
    return normalizeSpaces(value).replace(/\s+/g, ' ').trim();
  }

  function cleanMultiline(value) {
    return normalizeSpaces(value)
      .replace(/\r\n?/g, '\n')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function typeText(value) {
    return oneLine(String(value || '').normalize('NFKC'));
  }

  function makeHash(text) {
    const input = oneLine(text).toLowerCase().replace(/\s+/g, '');
    let hashA = 0x811c9dc5;
    let hashB = 0x9e3779b9;
    for (let index = 0; index < input.length; index += 1) {
      const code = input.charCodeAt(index);
      hashA ^= code;
      hashA = Math.imul(hashA, 0x01000193);
      hashB = Math.imul(hashB ^ code, 0x85ebca6b);
    }
    return (
      (hashA >>> 0).toString(16).padStart(8, '0') +
      (hashB >>> 0).toString(16).padStart(8, '0')
    );
  }

  function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function cssEscape(value) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(String(value));
    }
    return String(value).replace(/["\\]/g, '\\$&');
  }

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function formatDateTime(date) {
    return (
      date.getFullYear() +
      '-' +
      pad2(date.getMonth() + 1) +
      '-' +
      pad2(date.getDate()) +
      ' ' +
      pad2(date.getHours()) +
      ':' +
      pad2(date.getMinutes()) +
      ':' +
      pad2(date.getSeconds())
    );
  }

  function makeTimestampedFileName(prefix, date) {
    return (
      prefix +
      '_' +
      date.getFullYear() +
      pad2(date.getMonth() + 1) +
      pad2(date.getDate()) +
      '_' +
      pad2(date.getHours()) +
      pad2(date.getMinutes()) +
      '.txt'
    );
  }

  function makeExportFileName(date) {
    return makeTimestampedFileName('学习通题库', date);
  }

  /* ------------------------------------------------------------------ */
  /* DOM 文本提取                                                       */
  /* ------------------------------------------------------------------ */

  const PRUNE_SELECTOR = [
    'script',
    'style',
    'noscript',
    'template',
    'textarea',
    'input',
    'select',
    'button',
    '.newTestType',
    '.newZy_TItle',
    '.type_tit',
    '.question-type',
    '.colorShallow',
    '[class*="num_option"]',
    '.mark_answer',
    '.mark_answerBg',
    '.ans-job-icon',
    '.mark_letter',
    '.mark_name .type',
    '.score',
    '.mark_score',
    '.marking_cuo',
    '.marking_dui',
    '.marking_score',
    '.answer-analysis',
    '.analysis',
    '.reference-answer',
    '.referenceAnswer',
    '.aiArea',
    '.ai-area',
    '.question-type-tag'
  ].join(',');

  function isElement(value) {
    return Boolean(value && value.nodeType === 1);
  }

  function isVisible(element) {
    if (!isElement(element) || !element.isConnected) {
      return false;
    }
    try {
      const view =
        (element.ownerDocument && element.ownerDocument.defaultView) || window;
      const style = view.getComputedStyle(element);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse'
      ) {
        return false;
      }
      return element.getClientRects().length > 0;
    } catch (error) {
      return false;
    }
  }

  function replaceMathNotation(clone) {
    const ownerDocument = clone.ownerDocument || document;
    clone.querySelectorAll('mjx-container, .MathJax, .katex').forEach((node) => {
      const source = node.querySelector(
        'annotation[encoding="application/x-tex"], script[type^="math/tex"]'
      );
      const fallback = node.getAttribute('alttext') || node.getAttribute('aria-label') || '';
      const raw = source ? source.textContent.trim() : fallback.trim();
      node.replaceWith(ownerDocument.createTextNode(raw ? ` $${raw}$ ` : ' [公式] '));
    });
    clone.querySelectorAll('script[type^="math/tex"]').forEach((script) => {
      const raw = script.textContent.trim();
      script.replaceWith(ownerDocument.createTextNode(raw ? ` $${raw}$ ` : ' '));
    });
  }

  function replaceImages(clone) {
    const ownerDocument = clone.ownerDocument || document;
    clone.querySelectorAll('img').forEach((image) => {
      const alt = image.getAttribute('alt') || image.getAttribute('title') || '';
      image.replaceWith(
        ownerDocument.createTextNode(alt ? ` [图片:${oneLine(alt)}] ` : ' [图片] ')
      );
    });
  }

  function addLineBreaks(clone) {
    const ownerDocument = clone.ownerDocument || document;
    clone.querySelectorAll('br').forEach((br) => {
      br.replaceWith(ownerDocument.createTextNode('\n'));
    });
    clone
      .querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, section, article')
      .forEach((block) => {
        block.append(ownerDocument.createTextNode('\n'));
      });
  }

  /**
   * 从元素中提取适合写入 TXT 的文本：
   * - MathJax / KaTeX 保留 TeX 源码；
   * - 图片保留 alt 文本或 [图片] 占位；
   * - 去掉输入框、选项编号、答案、解析等非题干节点；
   * - 保留段落换行。
   */
  function textFromElement(element, options) {
    if (!isElement(element)) {
      return '';
    }
    const opts = options || {};
    const clone = element.cloneNode(true);

    replaceMathNotation(clone);
    replaceImages(clone);

    if (opts.prune !== false) {
      clone.querySelectorAll(PRUNE_SELECTOR).forEach((node) => node.remove());
    }
    if (Array.isArray(opts.removeSelectors)) {
      for (const selector of opts.removeSelectors) {
        if (!selector) {
          continue;
        }
        try {
          clone.querySelectorAll(selector).forEach((node) => node.remove());
        } catch (error) {
          // 某个页面结构不合法时忽略该选择器即可
        }
      }
    }

    addLineBreaks(clone);
    return cleanMultiline(clone.textContent || '');
  }

  /* ------------------------------------------------------------------ */
  /* 题型与题干                                                         */
  /* ------------------------------------------------------------------ */

  const NUMERIC_QUESTION_TYPES = {
    '0': '单选题',
    '1': '多选题',
    '2': '填空题',
    '3': '判断题',
    '4': '简答题'
  };

  const QUESTION_TYPE_PATTERNS = [
    [/不定项/, '不定项选择题'],
    [/多项选择|多选/, '多选题'],
    [/单项选择|单选/, '单选题'],
    [/判断/, '判断题'],
    [/名词解释/, '名词解释'],
    [/简答|问答|论述|计算|分析|材料|写作/, '简答题'],
    [/填空/, '填空题'],
    [/选择题/, '单选题']
  ];

  const QUESTION_TYPE_SELECTORS = [
    '.newTestType',
    '.newZy_TItle',
    '.type_tit',
    '.question-type',
    '[class*="TestType"]',
    '[class*="ztType"]',
    '.colorShallow'
  ];

  const STEM_SELECTORS = [
    '.qtContent',
    '.fontLabel',
    '.Zy_TItle .Zy_TI',
    '.Zy_TItle .clearfix',
    '.Zy_TItle',
    '.mark_name',
    '.question-stem',
    '.questionStem',
    '.question-content',
    '.subject-title',
    '.subject',
    '.question-title',
    '[data-role="stem"]',
    '.newZy_TItle'
  ];

  const STEM_PREFIX_PATTERNS = [
    /^[【\[（(]\s*(?:单项选择题|多项选择题|不定项选择题|单选题|多选题|选择题|判断题|填空题|简答题|问答题|论述题|名词解释|计算题|材料分析题|分析题|其他)\s*[】\]）)]\s*/u,
    /^(?:单项选择题|多项选择题|不定项选择题|单选题|多选题|选择题|判断题|填空题|简答题|问答题|论述题|名词解释|计算题|材料分析题|分析题)\s*[.、．:：]\s*/u,
    /^[（(]\s*共?\s*\d+(?:\.\d+)?\s*分\s*[）)]\s*/u,
    /^\d{1,3}(?:[、．:：)]\s*|\.\s+)/u
  ];

  function stripStemPrefix(text, type) {
    let output = cleanMultiline(text);
    for (let round = 0; round < 6; round += 1) {
      const before = output;
      for (const pattern of STEM_PREFIX_PATTERNS) {
        output = output.replace(pattern, '');
      }
      if (type && output.startsWith(type)) {
        const rawTail = output.slice(type.length);
        if (/^[\s.、．:：)）（(]/.test(rawTail)) {
          const tail = rawTail.replace(/^[\s.、．:：)）（(]+/, '');
          if (tail.length >= 2) {
            output = tail;
          }
        }
      }
      output = output.trim();
      if (output === before) {
        break;
      }
    }
    return output;
  }

  function detectQuestionType(container) {
    const values = [
      container.getAttribute('typeName'),
      container.getAttribute('typename'),
      container.getAttribute('data-question-type'),
      container.getAttribute('data-type-name'),
      container.getAttribute('data-type'),
      container.getAttribute('data-qtype')
    ];

    const labelNodes = container.querySelectorAll(QUESTION_TYPE_SELECTORS.join(','));
    labelNodes.forEach((node) => {
      const text = typeText(node.textContent);
      if (text && text.length <= 40) {
        values.push(text);
      }
    });

    const combined = typeText(values.filter(Boolean).join(' '));
    if (combined && /^[0-4]$/.test(combined)) {
      return NUMERIC_QUESTION_TYPES[combined] || null;
    }

    if (combined) {
      for (const [pattern, type] of QUESTION_TYPE_PATTERNS) {
        if (pattern.test(combined)) {
          return type;
        }
      }
    }

    // 部分学习通页面的题型只存在于 .TiMu[data="0|1|3"] 或选项 li[qtype] 中
    const numericFallback = [
      container.getAttribute('data'),
      container.getAttribute('qtype')
    ].concat(
      Array.from(container.querySelectorAll('[qtype]')).map((node) =>
        node.getAttribute('qtype')
      )
    );
    for (const rawValue of numericFallback) {
      const numericValue = typeText(rawValue);
      if (/^[0-4]$/.test(numericValue)) {
        return NUMERIC_QUESTION_TYPES[numericValue] || null;
      }
    }

    const optionTexts = [];
    container
      .querySelectorAll('.answerBg, .option, .Zy_ulTop li, .mark_letter li')
      .forEach((node) => {
        const text = oneLine(node.textContent);
        if (text && text.length <= 30) {
          optionTexts.push(text);
        }
      });
    if (
      optionTexts.length === 2 &&
      optionTexts.every((text) => /^(?:正确|错误|对|错|√|×|true|false|t|f)$/i.test(text))
    ) {
      return '判断题';
    }

    if (container.querySelector('input[type="checkbox"]')) {
      return '多选题';
    }
    if (container.querySelector('input[type="radio"]')) {
      return '单选题';
    }
    if (container.querySelector('textarea, [contenteditable="true"]')) {
      return '简答题';
    }
    if (container.querySelector('input[type="text"], input:not([type])')) {
      return '填空题';
    }
    return null;
  }

  function isInsideAnOption(element, container) {
    let node = element;
    while (node && node !== container) {
      if (
        isElement(node) &&
        node.matches(
          '.answerBg, .option, .Zy_ulTop li, .option-list li, .options li, .mark_letter li, li[role="radio"], li[role="checkbox"], li[role="option"], li[onclick*="addChoice"]'
        )
      ) {
        return true;
      }
      node = node.parentElement;
    }
    return false;
  }

  function extractStem(container, type) {
    for (const selector of STEM_SELECTORS) {
      let nodes;
      try {
        nodes = container.querySelectorAll(selector);
      } catch (error) {
        continue;
      }
      for (const node of nodes) {
        if (isInsideAnOption(node, container)) {
          continue;
        }
        if (
          node.closest(
            '.aiArea, .ai-area, .answer-analysis, .reference-answer, .referenceAnswer'
          )
        ) {
          continue;
        }
        const raw = textFromElement(node);
        const stem = stripStemPrefix(raw, type);
        if (stem.length >= 2) {
          return stem.slice(0, MAX_STEM_LENGTH);
        }
      }
    }

    const fallback = textFromElement(container, {
      prune: true,
      removeSelectors: [OPTION_SELECTORS.join(',')]
    });
    return stripStemPrefix(fallback, type).slice(0, MAX_STEM_LENGTH);
  }

  /* ------------------------------------------------------------------ */
  /* 选项提取                                                           */
  /* ------------------------------------------------------------------ */

  const OPTION_SELECTORS = [
    '.Zy_ulTop.qdDetail > li',
    '.Zy_ulTop > li',
    '.qtDetail > li',
    '.answerBg',
    '.option-list > li',
    '.options > li',
    '.mark_letter > li',
    'li[onclick*="addChoice"]',
    'li[role="radio"]',
    'li[role="checkbox"]',
    'li[role="option"]',
    'label.option'
  ];

  function stripOptionPrefix(text, key) {
    let output = oneLine(text);
    if (key) {
      const escapedKey = escapeRegExp(key);
      output = output.replace(new RegExp(`^${escapedKey}\\s*[.、．:：)）]\\s*`, 'i'), '');
      output = output.replace(new RegExp(`^${escapedKey}\\s+`, 'i'), '');
    }
    output = output.replace(/^[A-Ha-h]\s*[.、．:：)）]\s*/, '');
    return output.trim();
  }

  function optionKeyFromElement(element, index, text) {
    const direct = oneLine(
      element.getAttribute('data') ||
        element.getAttribute('data-option') ||
        element.getAttribute('data-key') ||
        element.getAttribute('data-value') ||
        ''
    );
    const directLetter = direct.match(/^([A-Ha-h])(?:[.、．:：)）])?$/);
    if (directLetter) {
      return directLetter[1].toUpperCase();
    }

    const keyElement = element.querySelector(
      '[class*="num_option"], .option-letter, .option-index, .option-key'
    );
    if (keyElement) {
      const raw = oneLine(
        keyElement.getAttribute('data') ||
          keyElement.getAttribute('data-option') ||
          keyElement.textContent
      );
      const letter = raw.match(/^([A-Ha-h])(?![A-Za-z])/);
      if (letter) {
        return letter[1].toUpperCase();
      }
    }

    const textValue = oneLine(text);
    const keyMatch = textValue.match(/^([A-Ha-h])\s*[.、．:：)）]/);
    if (keyMatch) {
      return keyMatch[1].toUpperCase();
    }
    const spacedKeyMatch = textValue.match(/^([A-Ha-h])\s+/);
    if (spacedKeyMatch) {
      return spacedKeyMatch[1].toUpperCase();
    }
    return String.fromCharCode(65 + index);
  }

  function parseOptionElement(element, index) {
    if (!isElement(element)) {
      return null;
    }
    const contentElement =
      element.querySelector(
        '.answer_p, .option-content, .option-text, .option-text-content, [data-role="option-text"]'
      ) || element;
    const text = textFromElement(contentElement, {
      prune: true,
      removeSelectors: [
        '[class*="num_option"]',
        '.option-letter',
        '.option-key',
        '.option-index',
        '.mark_letter',
        '.ans-job-icon'
      ]
    });
    if (!text) {
      return null;
    }
    const key = optionKeyFromElement(element, index, text);
    const cleanText = stripOptionPrefix(text, key);
    if (!cleanText) {
      return null;
    }
    return { key, text: cleanText };
  }

  function uniqueOptions(options) {
    const seen = new Set();
    return (options || []).filter((option) => {
      if (!option || !option.text) {
        return false;
      }
      const identity = `${option.key}\u0000${oneLine(option.text)}`;
      if (seen.has(identity)) {
        return false;
      }
      seen.add(identity);
      return true;
    });
  }

  function parseOptions(scope) {
    for (const selector of OPTION_SELECTORS) {
      let elements;
      try {
        elements = Array.from(scope.querySelectorAll(selector));
      } catch (error) {
        continue;
      }
      if (!elements.length) {
        continue;
      }
      const options = uniqueOptions(
        elements.map((element, index) => parseOptionElement(element, index))
      );
      if (options.length >= 2) {
        return options;
      }
    }

    // 部分页面选项是简单的 <ul><li>A. ...</li></ul>，没有 Chaoxing 风格类名
    try {
      const listItems = Array.from(scope.querySelectorAll('li')).filter((item) => {
        if (item.querySelector('li')) {
          return false;
        }
        const text = oneLine(item.textContent);
        return /^[A-Ha-h]\s*[.、．:：)）]/.test(text);
      });
      if (listItems.length >= 2) {
        const options = uniqueOptions(
          listItems.map((item, index) => parseOptionElement(item, index))
        );
        if (options.length >= 2) {
          return options;
        }
      }
    } catch (error) {
      // 忽略结构异常
    }

    return [];
  }

  function parseOptionsFromInputs(scope) {
    const inputs = Array.from(
      scope.querySelectorAll('input[type="radio"], input[type="checkbox"]')
    );
    if (inputs.length < 2) {
      return [];
    }
    const options = [];
    inputs.forEach((input, index) => {
      let label = input.closest('label');
      if (!label && input.id) {
        try {
          label = scope.querySelector(`label[for="${cssEscape(input.id)}"]`);
        } catch (error) {
          label = null;
        }
      }
      const source = label || input.parentElement;
      if (!source) {
        return;
      }
      const text = textFromElement(source, {
        prune: true,
        removeSelectors: [
          '[class*="num_option"]',
          '.mark_letter',
          '.ans-job-icon'
        ]
      });
      if (!text) {
        return;
      }
      const key = optionKeyFromElement(source, index, text);
      const cleanText = stripOptionPrefix(text, key);
      if (cleanText) {
        options.push({ key, text: cleanText });
      }
    });
    return uniqueOptions(options);
  }

  function findQuestionId(container) {
    const candidates = [
      container.getAttribute('qid'),
      container.getAttribute('data-qid'),
      container.getAttribute('data-pid'),
      container.getAttribute('data'),
      container.getAttribute('id')
    ];
    const block = container.closest('.singleQuesId, .questionLi, .mark_item, .TiMu');
    if (block) {
      candidates.push(
        block.getAttribute('data'),
        block.getAttribute('id'),
        block.getAttribute('qid'),
        block.getAttribute('data-qid')
      );
    }
    const input = container.querySelector('input[id^="answer"]');
    if (input) {
      candidates.push(input.getAttribute('id'));
    }
    const qidElement = container.querySelector('li[qid]');
    if (qidElement) {
      candidates.push(qidElement.getAttribute('qid'));
    }
    for (const candidate of candidates) {
      const match = String(candidate || '').match(/\d{4,}/);
      if (match) {
        return match[0];
      }
    }
    return '';
  }

  function resolveOptions(container) {
    let options = parseOptions(container);
    if (options.length >= 2) {
      return options;
    }

    const qid = findQuestionId(container);
    if (qid) {
      const scopes = [
        container.closest('.singleQuesId, .questionLi, .mark_item, .TiMu'),
        container.parentElement,
        container.ownerDocument
      ].filter(Boolean);
      for (const scope of scopes) {
        for (const selector of [
          `li[qid="${qid}"]`,
          `li[data-qid="${qid}"]`,
          `li[data="${qid}"]`
        ]) {
          let elements;
          try {
            elements = Array.from(scope.querySelectorAll(selector));
          } catch (error) {
            continue;
          }
          if (elements.length < 2) {
            continue;
          }
          const externalOptions = uniqueOptions(
            elements.map((element, index) => parseOptionElement(element, index))
          );
          if (externalOptions.length >= 2) {
            return externalOptions;
          }
        }
      }
    }

    const inputOptions = parseOptionsFromInputs(container);
    if (inputOptions.length >= 2) {
      return inputOptions;
    }
    return options;
  }

  /* ------------------------------------------------------------------ */
  /* 题目识别与入库                                                     */
  /* ------------------------------------------------------------------ */

  const QUESTION_SELECTORS = [
    '.questionLi',
    '.TiMu.newTiMu',
    '.TiMu',
    '.singleQuesId',
    '.mark_item',
    '.question-item',
    '.subject-item',
    '.exercise-question',
    '[data-question-id]',
    '[data-questionid]'
  ];

  const QUESTION_SELECTOR_ALL = QUESTION_SELECTORS.join(',');
  const WATCH_SELECTOR = [
    ...QUESTION_SELECTORS,
    ...OPTION_SELECTORS,
    'input[type="radio"]',
    'input[type="checkbox"]'
  ].join(',');

  function hasQuestionForm(container) {
    return Boolean(
      container.querySelector(
        'input, textarea, select, [contenteditable="true"], [role="textbox"]'
      )
    );
  }

  function isGarbledText(text) {
    const chars = Array.from(text);
    if (chars.length < 12) {
      return false;
    }
    const suspicious = chars.filter((char) => {
      const code = char.codePointAt(0);
      return (
        (code >= 0xe000 && code <= 0xf8ff) ||
        char === '\ufffd' ||
        (code >= 0xf0000 && code <= 0xffffd)
      );
    }).length;
    return suspicious / chars.length > 0.2;
  }

  function extractQuestionNumber(container) {
    const aria = oneLine(container.getAttribute('aria-label') || '');
    let match = aria.match(/题目\s*(\d{1,4})/);
    if (match) {
      return match[1];
    }

    const headingSelectors = ['.mark_name', '.question-title', '.Zy_TItle', 'h3'];
    for (const selector of headingSelectors) {
      const element = container.querySelector(selector);
      if (!element) {
        continue;
      }
      const text = oneLine(element.textContent);
      match = text.match(/^(?:第\s*)?(\d{1,4})\s*[.、．]/);
      if (match) {
        return match[1];
      }
      match = text.match(/^第\s*(\d{1,4})\s*题/);
      if (match) {
        return match[1];
      }
    }

    const numberElement = container.querySelector(
      '.mark_name .fl, .Zy_TItle .fl, .Zy_TItle i, .mark_name i, i.fl, .fl'
    );
    if (numberElement) {
      const text = oneLine(numberElement.textContent);
      if (/^\d{1,4}$/.test(text)) {
        return text;
      }
    }
    return '';
  }

  function cleanAnswerValue(value) {
    let text = oneLine(value);
    text = text.replace(
      /^(?:我的答案|正确答案|参考答案|标准答案|你的答案|答案)\s*[：:]\s*/i,
      ''
    );
    return text.trim();
  }

  function readAnswerElement(element) {
    if (!element) {
      return '';
    }
    return cleanAnswerValue(textFromElement(element));
  }

  function readAnswerGroup(scope, primarySelector, fallbackSelector) {
    const primary = Array.from(scope.querySelectorAll(primarySelector));
    const nodes = primary.length
      ? primary
      : Array.from(scope.querySelectorAll(fallbackSelector));
    const nodeSet = new Set(nodes);
    const roots = nodes.filter((node) => {
      let parent = node.parentElement;
      while (parent) {
        if (nodeSet.has(parent)) {
          return false;
        }
        parent = parent.parentElement;
      }
      return true;
    });
    const values = [];
    for (const node of roots) {
      const text = readAnswerElement(node);
      if (text) {
        values.push(text);
      }
    }
    return values.join('；');
  }

  function normalizeAnswerValue(raw, options) {
    const cleaned = cleanAnswerValue(raw);
    if (!cleaned) {
      return { raw: '', value: '', letters: '', parts: [] };
    }

    const optionList = Array.isArray(options) ? options : [];
    const byKey = new Map(
      optionList.map((option) => [oneLine(option.key).toUpperCase(), option])
    );
    const truePattern = /^(?:正确|对|√|true|t|是|真)$/i;
    const falsePattern = /^(?:错误|错|×|false|f|否|假)$/i;

    const stripped = cleaned.replace(/[\s、,，;；\/|.．:：()（）\[\]【】]/g, '');
    if (optionList.length && /^[A-Za-z]+$/.test(stripped)) {
      const letters = Array.from(new Set(stripped.toUpperCase().split(''))).sort();
      if (letters.length && letters.every((letter) => byKey.has(letter))) {
        return {
          raw: cleaned,
          value: letters.join(''),
          letters: letters.join(''),
          parts: letters.map((letter) => byKey.get(letter))
        };
      }
    }

    let option = null;
    if (truePattern.test(cleaned)) {
      option = optionList.find((item) => truePattern.test(oneLine(item.text))) || null;
    } else if (falsePattern.test(cleaned)) {
      option = optionList.find((item) => falsePattern.test(oneLine(item.text))) || null;
    }
    if (option) {
      return {
        raw: cleaned,
        value: option.key,
        letters: option.key,
        parts: [option]
      };
    }

    option = optionList.find((item) => oneLine(item.text) === cleaned) || null;
    if (option) {
      return {
        raw: cleaned,
        value: option.key,
        letters: option.key,
        parts: [option]
      };
    }

    const prefixed =
      cleaned.match(/^([A-Ha-h])\s*[.、．:：)）]\s*(.+)$/) ||
      cleaned.match(/^([A-Ha-h])\s+(.+)$/);
    if (prefixed) {
      const key = prefixed[1].toUpperCase();
      const candidate = byKey.get(key);
      if (candidate && oneLine(prefixed[2]) === oneLine(candidate.text)) {
        return {
          raw: cleaned,
          value: key,
          letters: key,
          parts: [candidate]
        };
      }
    }

    return { raw: cleaned, value: cleaned, letters: '', parts: [] };
  }

  function canonicalAnswerValue(info) {
    if (!info) {
      return '';
    }
    if (info.letters) {
      return (
        'letters:' +
        info.letters.toUpperCase().split('').sort().join('')
      );
    }
    const value = oneLine(info.value);
    if (!value) {
      return '';
    }
    const truePattern = /^(?:正确|对|√|true|t|是|真)$/i;
    const falsePattern = /^(?:错误|错|×|false|f|否|假)$/i;
    if (truePattern.test(value)) {
      return 'bool:true';
    }
    if (falsePattern.test(value)) {
      return 'bool:false';
    }
    const compact = value
      .replace(/[\s、,，;；\/|.．:：()（）\[\]【】]/g, '')
      .toLowerCase();
    if (!compact) {
      return '';
    }
    if (/^[a-z]+$/.test(compact)) {
      return 'letters:' + compact;
    }
    return 'text:' + compact;
  }

  function answersEqual(left, right) {
    const leftValue = canonicalAnswerValue(left);
    const rightValue = canonicalAnswerValue(right);
    return Boolean(leftValue && leftValue === rightValue);
  }

  function findVisibleMarker(container, selector) {
    if (container.matches(selector) && isVisible(container)) {
      return true;
    }
    return Array.from(container.querySelectorAll(selector)).some((node) =>
      isVisible(node)
    );
  }

  function extractAnswerInfo(container, options) {
    const answerRoot = container.querySelector('.mark_answer, .markAnswer');
    const scope = answerRoot || container;

    let correctRaw = readAnswerGroup(
      scope,
      '.rightAnswerContent, .correctAnswerContent, [class*="rightAnswerContent"]',
      '.mark_key .colorGreen, .mark_fill.colorGreen, .mark_key [class*="correctAnswer"]'
    );

    let hasMyAnswerSlot = Boolean(
      scope.querySelector(
        '.stuAnswerContent, .myAnswerContent, [class*="stuAnswerContent"]'
      ) ||
        scope.querySelector(
          '.mark_key .colorDeep, .mark_fill.colorDeep, .mark_key [class*="myAnswer"]'
        )
    );
    let myRaw = readAnswerGroup(
      scope,
      '.stuAnswerContent, .myAnswerContent, [class*="stuAnswerContent"]',
      '.mark_key .colorDeep, .mark_fill.colorDeep, .mark_key [class*="myAnswer"]'
    );

    // 兜底：个别版本把答案区换了类名，但页面上仍然有“我的答案：/正确答案：”
    // 文字。只在结构化选择器没取到时读取，避免干扰正常页面。
    if (!correctRaw || !hasMyAnswerSlot) {
      const flatText = oneLine(textFromElement(scope));
      if (!correctRaw) {
        const correctMatch = flatText.match(
          /(?:正确答案|参考答案|标准答案)\s*[：:]\s*(.*?)(?=\s*(?:我的答案|你的答案|答案解析|解析|得分|\d+(?:\.\d+)?\s*分)|$)/i
        );
        if (correctMatch) {
          correctRaw = cleanAnswerValue(correctMatch[1]);
        }
      }
      if (!hasMyAnswerSlot) {
        const myMatch = flatText.match(
          /(?:我的答案|你的答案|作答答案)\s*[：:]\s*(.*?)(?=\s*(?:正确答案|参考答案|标准答案|答案解析|解析|得分|\d+(?:\.\d+)?\s*分)|$)/i
        );
        if (myMatch) {
          hasMyAnswerSlot = true;
          myRaw = cleanAnswerValue(myMatch[1]);
        }
      }
    }

    const correctInfo = normalizeAnswerValue(correctRaw, options);
    const myInfo = normalizeAnswerValue(myRaw, options);

    const wrongMark = findVisibleMarker(
      container,
      '.marking_cuo, .marking_wrong, [class*="marking_cuo"]'
    );
    const rightMark = findVisibleMarker(
      container,
      '.marking_dui, .marking_right, [class*="marking_dui"]'
    );

    let wrong = null;
    if (wrongMark) {
      wrong = true;
    } else if (rightMark) {
      wrong = false;
    } else if (correctRaw && hasMyAnswerSlot) {
      wrong = !answersEqual(correctInfo, myInfo);
    }

    const analysisElement = scope.querySelector(
      '.qtAnalysis, .mark_analysis, .analysisDiv .analysis'
    );
    let analysis = analysisElement
      ? textFromElement(analysisElement)
      : '';
    analysis = analysis.replace(/^\s*(?:答案解析|解析)\s*[：:]\s*/, '').trim();
    if (/^(?:难易度|知识点)\s*[：:]/.test(analysis)) {
      analysis = '';
    }

    return {
      number: extractQuestionNumber(container),
      graded: Boolean(correctRaw),
      correctAnswer: correctInfo.value,
      correctAnswerRaw: correctRaw,
      correctAnswerInfo: correctInfo,
      myAnswer: myInfo.value,
      myAnswerRaw: myRaw,
      myAnswerInfo: myInfo,
      hasMyAnswerSlot,
      wrong,
      analysis
    };
  }

  function extractQuestion(container) {
    const detectedType = detectQuestionType(container);
    const type = detectedType || TYPE_FALLBACK;
    const stem = extractStem(container, detectedType);
    if (!stem || stem.length < 2) {
      return null;
    }

    const options = resolveOptions(container);
    const specific =
      container.matches('.TiMu, .questionLi, .singleQuesId, .question-item');
    if (!specific && !detectedType && options.length < 1 && !hasQuestionForm(container)) {
      return null;
    }

    const warnings = [];
    if (isGarbledText(stem) || options.some((option) => isGarbledText(option.text))) {
      warnings.push('检测到字体加密或乱码，题目文字可能无法正常阅读');
    }
    if (/选择|判断/.test(type) && options.length < 2) {
      warnings.push('未提取到完整选项，请核对页面结构');
    }

    let answerInfo = {};
    try {
      answerInfo = extractAnswerInfo(container, options);
    } catch (error) {
      console.warn('[学习通题库] 识别答案失败', error);
    }

    return {
      id: makeHash(stem),
      type,
      stem,
      options,
      warning: warnings.join('；'),
      ...answerInfo
    };
  }

  function getCandidateNodes(selector, rootDocument) {
    let nodes;
    try {
      nodes = Array.from((rootDocument || document).querySelectorAll(selector));
    } catch (error) {
      return [];
    }
    return nodes.filter(isVisible);
  }

  function collectQuestionsFromDocument(rootDocument) {
    const allCandidates = [];
    const candidateSet = new Set();

    for (const selector of QUESTION_SELECTORS) {
      for (const node of getCandidateNodes(selector, rootDocument)) {
        if (!candidateSet.has(node)) {
          candidateSet.add(node);
          allCandidates.push(node);
        }
      }
    }

    // 新版批改页的题目容器可能换了类名。以每题唯一的 .mark_answer 为锚点，
    // 把它向上“只包含一个答案块”的祖先也加入候选，避免整页只识别到最外层。
    let answerAnchors = [];
    try {
      answerAnchors = Array.from(
        rootDocument.querySelectorAll('.mark_answer, .markAnswer')
      );
    } catch (error) {
      answerAnchors = [];
    }
    for (const anchor of answerAnchors) {
      let parent = anchor.parentElement;
      while (
        parent &&
        parent !== rootDocument.body &&
        parent !== rootDocument.documentElement
      ) {
        let answerCount = 0;
        try {
          answerCount = parent.querySelectorAll('.mark_answer, .markAnswer').length;
        } catch (error) {
          answerCount = 0;
        }
        if (answerCount !== 1) {
          break;
        }
        if (!candidateSet.has(parent)) {
          candidateSet.add(parent);
          allCandidates.push(parent);
        }
        parent = parent.parentElement;
      }
    }

    // 先分别尝试提取。只有“本身就是有效题目”的候选，才有资格淘汰它的祖先容器。
    // 这样外层整页容器不会把内层真实题目吞掉；而题目内部无题干/无选项的小标记
    // 因为提取失败，也不会反过来把真正题目容器挤掉。
    const evaluated = [];
    for (const container of allCandidates) {
      let question = null;
      try {
        question = extractQuestion(container);
      } catch (error) {
        question = null;
      }
      if (question) {
        evaluated.push({ container, question });
      }
    }

    const validSet = new Set(evaluated.map((item) => item.container));
    const ancestorSet = new Set();
    for (const item of evaluated) {
      let parent = item.container.parentElement;
      while (parent) {
        if (validSet.has(parent)) {
          ancestorSet.add(parent);
        }
        parent = parent.parentElement;
      }
    }

    const eligible = evaluated
      .filter((item) => !ancestorSet.has(item.container))
      .sort((left, right) => {
        if (left.container === right.container) {
          return 0;
        }
        return left.container.compareDocumentPosition(right.container) &
          Node.DOCUMENT_POSITION_FOLLOWING
          ? -1
          : 1;
      });

    const results = [];
    const seen = new Set();
    for (const item of eligible) {
      if (seen.has(item.question.id)) {
        continue;
      }
      seen.add(item.question.id);
      results.push(item.question);
    }
    return results;
  }

  function getAccessibleDocuments(rootDocument) {
    const documents = [];
    const seen = new Set();
    const visit = (doc) => {
      if (!doc || seen.has(doc)) {
        return;
      }
      seen.add(doc);
      documents.push(doc);

      let frames;
      try {
        frames = doc.querySelectorAll('iframe, frame');
      } catch (error) {
        return;
      }
      frames.forEach((frame) => {
        let childDocument = null;
        try {
          childDocument = frame.contentDocument;
        } catch (error) {
          childDocument = null;
        }
        if (childDocument) {
          visit(childDocument);
        }
      });
    };
    visit(rootDocument || document);
    return documents;
  }

  function collectQuestions() {
    if (!IS_TOP) {
      return collectQuestionsFromDocument(document);
    }

    const results = [];
    const seen = new Set();
    for (const doc of getAccessibleDocuments(document)) {
      for (const question of collectQuestionsFromDocument(doc)) {
        if (seen.has(question.id)) {
          continue;
        }
        seen.add(question.id);
        results.push(question);
      }
    }
    return results;
  }

  function getPageLabel() {
    const firstText = (selectors) => {
      for (const selector of selectors) {
        let element;
        try {
          element = document.querySelector(selector);
        } catch (error) {
          continue;
        }
        if (element) {
          const text = oneLine(textFromElement(element));
          if (text) {
            return text;
          }
        }
      }
      return '';
    };

    const courseLabel = firstText([
      '.courseName',
      '.course-name',
      '.course-title',
      '.courseTitle',
      '.course_info h1',
      '.courseInfo h1'
    ]);
    const workLabel = firstText([
      '.workTitle',
      '.work-title',
      '.workName',
      '.work-name',
      '.examTitle',
      '.exam-title',
      '.testTitle',
      '.test-title',
      '.homework-title',
      '.mark_title'
    ]);

    let title = oneLine(document.title).replace(
      /\s*[-_|—]\s*(?:学习通|超星学习通|超星).*$/i,
      ''
    );
    if (!title || title === '学习通' || title === '超星学习通') {
      title = '';
    }

    return (
      [courseLabel, workLabel].filter(Boolean).join(' / ') ||
      title ||
      location.hostname
    ).slice(0, 120);
  }

  function getCurrentSource() {
    return {
      label: getPageLabel(),
      url: location.href.split('#')[0].slice(0, 500),
      at: Date.now()
    };
  }

  /**
   * 旧版（<= 1.0.0）可能把整页外层 .TiMu 当成第一题，导致：
   * - 题干 = 第一题标题 + 第一题选项
   * - 选项 = 整页所有题的选项
   * 更新后第一题会以正确的短题干再次被识别。这里做一次保守的自动修复：
   * 只有当旧题干以新题干开头、旧选项明显多得多且前几项完全一致时才替换。
   */
  function findContaminatedQuestion(bank, incoming) {
    const incomingStem = oneLine(incoming.stem);
    const incomingOptions = incoming.options || [];
    if (!incomingStem || incomingOptions.length < 2) {
      return null;
    }
    for (const item of bank.questions) {
      if (!item || item.id === incoming.id) {
        continue;
      }
      const oldStem = oneLine(item.stem);
      const oldOptions = Array.isArray(item.options) ? item.options : [];
      if (oldOptions.length < 12 || oldOptions.length < incomingOptions.length + 4) {
        continue;
      }
      if (oldStem.length < incomingStem.length + 8) {
        continue;
      }
      if (!oldStem.startsWith(incomingStem)) {
        continue;
      }
      const prefixMatches = incomingOptions.every((option, index) => {
        const oldOption = oldOptions[index];
        return (
          oldOption &&
          oldOption.key === option.key &&
          oneLine(oldOption.text) === oneLine(option.text)
        );
      });
      if (prefixMatches) {
        return item;
      }
    }
    return null;
  }

  function isContaminatedWrapperRecord(item) {
    if (!item) {
      return false;
    }
    const options = Array.isArray(item.options) ? item.options : [];
    if (options.length < 30) {
      return false;
    }
    const stem = oneLine(item.stem || '');
    const markers = [
      /题量\s*[:：]\s*\d+/,
      /满分\s*[:：]\s*\d+/,
      /作答时间\s*[:：]/,
      /最终成绩/,
      /查看作答记录/,
      /本次成绩/
    ];
    let matches = 0;
    for (const marker of markers) {
      if (marker.test(stem)) {
        matches += 1;
      }
    }
    return matches >= 3;
  }

  function mergeQuestions(questions, source) {
    if (!questions.length) {
      return { added: 0, changed: 0, total: readBank().questions.length };
    }

    const bank = readBank();
    const indexById = new Map(bank.questions.map((item) => [item.id, item]));
    const now = Date.now();
    let added = 0;
    let changed = 0;

    // 清掉旧版把“整页说明 + 全部选项”收成一条的坏记录；只在新版一次扫描到
    // 多道有效题时清理，避免无关的单题操作误删。
    if (questions.length >= 2) {
      const wrappers = bank.questions.filter(isContaminatedWrapperRecord);
      if (wrappers.length) {
        const wrapperIds = new Set(wrappers.map((item) => item.id));
        bank.questions = bank.questions.filter((item) => !wrapperIds.has(item.id));
        for (const id of wrapperIds) {
          indexById.delete(id);
        }
        changed += wrappers.length;
      }
    }

    for (const question of questions) {
      let existing = indexById.get(question.id);
      if (!existing) {
        const contaminated = findContaminatedQuestion(bank, question);
        if (contaminated) {
          indexById.delete(contaminated.id);
          contaminated.id = question.id;
          contaminated.type = question.type;
          contaminated.stem = question.stem;
          contaminated.options = question.options;
          contaminated.warning = question.warning || '';
          indexById.set(contaminated.id, contaminated);
          changed += 1;
          continue;
        }

        const stored = {
          id: question.id,
          type: question.type,
          stem: question.stem,
          options: question.options,
          warning: question.warning || '',
          source: source,
          firstSeen: now
        };
        bank.questions.push(stored);
        indexById.set(stored.id, stored);
        added += 1;
        continue;
      }

      let isChanged = false;
      if (existing.type === TYPE_FALLBACK && question.type !== TYPE_FALLBACK) {
        existing.type = question.type;
        isChanged = true;
      }

      const existingOptions = Array.isArray(existing.options) ? existing.options : [];
      const existingLength = existingOptions.reduce(
        (total, option) => total + oneLine(option.text || '').length,
        0
      );
      const newLength = question.options.reduce(
        (total, option) => total + oneLine(option.text || '').length,
        0
      );
      if (
        question.options.length > existingOptions.length ||
        (question.options.length === existingOptions.length && newLength > existingLength + 3)
      ) {
        existing.options = question.options;
        isChanged = true;
      }

      if ((existing.warning || '') !== (question.warning || '')) {
        existing.warning = question.warning || '';
        isChanged = true;
      }

      if (isChanged) {
        changed += 1;
      }
    }

    if (added > 0 || changed > 0) {
      bank.updatedAt = now;
      if (!store.set(BANK_KEY, bank)) {
        throw new Error('题库写入失败（浏览器存储不可用或空间不足）');
      }
    }

    return { added, changed, total: bank.questions.length };
  }

  const pendingQuestionUploads = new Map();

  function isTrustedFrameOrigin(origin) {
    try {
      const host = new URL(origin).hostname.toLowerCase();
      const topHost = location.hostname.toLowerCase();
      return (
        host === topHost ||
        host.endsWith(`.${topHost}`) ||
        topHost.endsWith(`.${host}`) ||
        host === 'chaoxing.com' ||
        host.endsWith('.chaoxing.com')
      );
    } catch (error) {
      return false;
    }
  }

  function makeUploadId() {
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function sanitizeIncomingSource(source) {
    const raw = source && typeof source === 'object' ? source : {};
    const label = oneLine(raw.label).slice(0, 120) || '学习通';
    const url = typeof raw.url === 'string' ? raw.url.slice(0, 500) : '';
    return { label, url, at: Date.now() };
  }

  function sanitizeIncomingQuestions(rawQuestions) {
    if (!Array.isArray(rawQuestions)) {
      return [];
    }
    const cleaned = [];
    for (const item of rawQuestions.slice(0, 500)) {
      if (!item || typeof item !== 'object') {
        continue;
      }
      const stem = cleanMultiline(item.stem).slice(0, MAX_STEM_LENGTH);
      if (stem.length < 2) {
        continue;
      }
      const options = [];
      if (Array.isArray(item.options)) {
        for (const option of item.options.slice(0, 30)) {
          if (!option || typeof option !== 'object') {
            continue;
          }
          const text = oneLine(option.text).slice(0, 2000);
          if (!text) {
            continue;
          }
          const key =
            oneLine(option.key).slice(0, 4) ||
            String.fromCharCode(65 + Math.min(options.length, 25));
          options.push({ key, text });
        }
      }
      const safeOptions = uniqueOptions(options);
      const number = oneLine(item.number).slice(0, 20);
      const correctAnswerRaw = oneLine(item.correctAnswerRaw || item.correctAnswer).slice(0, 1000);
      const myAnswerRaw = oneLine(item.myAnswerRaw || item.myAnswer).slice(0, 1000);
      const correctAnswerInfo = normalizeAnswerValue(correctAnswerRaw, safeOptions);
      const myAnswerInfo = normalizeAnswerValue(myAnswerRaw, safeOptions);
      cleaned.push({
        id: makeHash(stem),
        type: typeText(item.type).slice(0, 30) || TYPE_FALLBACK,
        stem,
        options: safeOptions,
        warning: oneLine(item.warning).slice(0, 300),
        number,
        graded: Boolean(correctAnswerRaw),
        correctAnswer: correctAnswerInfo.value,
        correctAnswerRaw,
        correctAnswerInfo,
        myAnswer: myAnswerInfo.value,
        myAnswerRaw,
        myAnswerInfo,
        hasMyAnswerSlot: Boolean(item.hasMyAnswerSlot),
        wrong: item.wrong === true ? true : item.wrong === false ? false : null,
        analysis: cleanMultiline(item.analysis).slice(0, 3000)
      });
    }
    return cleaned;
  }

  function sendQuestionsToTop(questions, source, options) {
    if (IS_TOP) {
      mergeQuestions(questions, source);
      return;
    }

    const opts = options || {};
    const correctionOnly = Boolean(opts.correctionOnly);
    const id = makeUploadId();
    const payload = {
      [QUESTIONS_MESSAGE]: true,
      id,
      frameId: FRAME_ID,
      correctionOnly,
      questions,
      source
    };
    let attempts = 0;
    const pending = { timer: null };

    const fallbackMerge = () => {
      if (!pendingQuestionUploads.has(id)) {
        return;
      }
      pendingQuestionUploads.delete(id);
      if (correctionOnly) {
        return;
      }
      try {
        mergeQuestions(questions, source);
      } catch (error) {
        console.warn('[学习通题库] 子 frame 题库写入失败', error);
      }
    };

    const attempt = () => {
      if (!pendingQuestionUploads.has(id)) {
        return;
      }
      attempts += 1;
      try {
        window.top.postMessage(payload, '*');
      } catch (error) {
        // postMessage 失败时继续按重试流程处理
      }
      pending.timer = window.setTimeout(() => {
        if (!pendingQuestionUploads.has(id)) {
          return;
        }
        if (attempts >= MAX_UPLOAD_ATTEMPTS) {
          fallbackMerge();
        } else {
          attempt();
        }
      }, UPLOAD_RETRY_MS);
    };

    pendingQuestionUploads.set(id, pending);
    attempt();
  }

  function receiveUploadedQuestions(data, sourceWindow) {
    if (!IS_TOP || !data || data[QUESTIONS_MESSAGE] !== true) {
      return false;
    }
    const questions = sanitizeIncomingQuestions(data.questions);
    const source = sanitizeIncomingSource(data.source);
    const correctionOnly = data.correctionOnly === true;
    let result = {
      added: 0,
      changed: 0,
      total: readBank().questions.length
    };

    if (!correctionOnly && canRecordToBank()) {
      try {
        result = mergeQuestions(questions, source);
      } catch (error) {
        console.warn('[学习通题库] 合并子 frame 题目失败', error);
        return false;
      }
    }

    try {
      updateCorrectionFrame(
        typeof data.frameId === 'string' && data.frameId ? data.frameId : 'child',
        questions,
        source.url
      );
    } catch (error) {
      console.warn('[学习通题库] 更新订正模式失败', error);
    }

    if (sourceWindow && data.id) {
      try {
        sourceWindow.postMessage(
          { [QUESTIONS_ACK]: true, id: data.id },
          '*'
        );
      } catch (error) {
        // 子 frame 已关闭时忽略确认
      }
    }

    updateUI();
    if (!correctionOnly && (result.added > 0 || result.changed > 0)) {
      scheduleFileSync();
    }
    if (result.added > 0 || correctionQuestions.length > 0) {
      maybeAutoOpenPanel();
    }
    noteFrameAssessmentUrl(source.url);
    return true;
  }

  /* ------------------------------------------------------------------ */
  /* TXT 内容                                                           */
  /* ------------------------------------------------------------------ */

  function buildTypeSummary(questions) {
    const counts = new Map();
    for (const question of questions) {
      const type = question.type || TYPE_FALLBACK;
      counts.set(type, (counts.get(type) || 0) + 1);
    }
    return Array.from(counts.entries())
      .sort((left, right) => right[1] - left[1])
      .map(([type, count]) => `${type} ${count}`)
      .join('；');
  }

  function formatBankAsTxt(bank) {
    const questions = Array.isArray(bank.questions) ? bank.questions : [];
    const lines = [];
    lines.push('学习通题库');
    lines.push(`生成时间：${formatDateTime(new Date())}`);
    lines.push(`题目数量：${questions.length}`);
    if (questions.length) {
      lines.push(`题型统计：${buildTypeSummary(questions)}`);
    }
    lines.push('说明：仅记录题干与选项，不含答案；由本地浏览器自动整理。');
    lines.push('='.repeat(64));
    lines.push('');

    if (!questions.length) {
      lines.push('（题库为空）');
      return lines.join('\r\n') + '\r\n';
    }

    questions.forEach((question, index) => {
      lines.push(`【${index + 1}】${question.type || TYPE_FALLBACK}`);
      const sourceLabel = question.source && question.source.label;
      if (sourceLabel) {
        lines.push(`来源：${sourceLabel}`);
      }
      if (question.warning) {
        lines.push(`提示：${question.warning}`);
      }
      lines.push('题干：');
      const stemLines = cleanMultiline(question.stem).split('\n');
      for (const stemLine of stemLines) {
        lines.push(stemLine);
      }

      const options = Array.isArray(question.options) ? question.options : [];
      if (options.length) {
        lines.push('选项：');
        for (const option of options) {
          lines.push(`${option.key || '?'}. ${option.text || ''}`);
        }
      } else if (/选择|判断/.test(question.type || '')) {
        lines.push('选项：（未提取到选项）');
      }

      if (index < questions.length - 1) {
        lines.push('');
        lines.push('-'.repeat(52));
        lines.push('');
      }
    });

    return lines.join('\r\n') + '\r\n';
  }

  function parseBankFromTxt(rawText) {
    const text = String(rawText || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r\n?/g, '\n');
    if (!text.trimStart().startsWith('学习通题库')) {
      return null;
    }

    const headers = [];
    const headerPattern = /^【(\d+)】(.*)$/gm;
    let match;
    while ((match = headerPattern.exec(text))) {
      headers.push({
        start: match.index,
        end: headerPattern.lastIndex,
        type: typeText(match[2]) || TYPE_FALLBACK
      });
    }

    const questions = [];
    for (let index = 0; index < headers.length; index += 1) {
      const header = headers[index];
      const blockEnd = index + 1 < headers.length
        ? headers[index + 1].start
        : text.length;
      const rawLines = text.slice(header.end, blockEnd).split('\n');
      const lines = rawLines.filter(
        (line) => !/^\s*-{10,}\s*$/.test(line)
      );

      let sourceLabel = '';
      let warning = '';
      let stemStart = -1;
      let optionsStart = -1;
      for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
        const line = lines[lineIndex];
        if (line.startsWith('来源：')) {
          sourceLabel = line.slice(3).trim();
          continue;
        }
        if (line.startsWith('提示：')) {
          warning = line.slice(3).trim();
          continue;
        }
        if (line === '题干：') {
          stemStart = lineIndex;
          continue;
        }
        if (line.startsWith('选项：')) {
          optionsStart = lineIndex;
          break;
        }
      }
      if (stemStart < 0) {
        continue;
      }

      const stemLines = lines.slice(
        stemStart + 1,
        optionsStart >= 0 ? optionsStart : lines.length
      );
      while (stemLines.length && !stemLines[stemLines.length - 1].trim()) {
        stemLines.pop();
      }
      const stem = cleanMultiline(stemLines.join('\n'));
      if (stem.length < 2) {
        continue;
      }

      const options = [];
      if (optionsStart >= 0) {
        const optionLines = lines.slice(optionsStart + 1);
        for (const rawLine of optionLines) {
          const line = rawLine.trim();
          if (!line) {
            continue;
          }
          if (line === '（未提取到选项）') {
            continue;
          }
          const optionMatch = line.match(/^([A-Za-z][A-Za-z0-9_]*?)\.\s?(.*)$/);
          if (optionMatch) {
            options.push({
              key: optionMatch[1],
              text: oneLine(optionMatch[2])
            });
          } else if (options.length) {
            const last = options[options.length - 1];
            last.text = oneLine(`${last.text} ${line}`);
          }
        }
      }

      const question = {
        id: makeHash(stem),
        type: header.type,
        stem,
        options: uniqueOptions(options),
        warning: oneLine(warning).slice(0, 300),
        firstSeen: Date.now()
      };
      if (sourceLabel) {
        question.source = {
          label: oneLine(sourceLabel).slice(0, 120),
          url: '',
          at: Date.now()
        };
      }
      questions.push(question);
    }

    const seen = new Set();
    const uniqueQuestions = questions.filter((question) => {
      if (seen.has(question.id)) {
        return false;
      }
      seen.add(question.id);
      return true;
    });
    return {
      version: 1,
      updatedAt: Date.now(),
      questions: uniqueQuestions
    };
  }

  function downloadText(text, fileName) {
    const blob = new Blob(['\ufeff', text], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.style.display = 'none';
    const parent = document.body || document.documentElement;
    parent.appendChild(anchor);
    anchor.click();
    window.setTimeout(() => {
      anchor.remove();
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function exportTxt() {
    const bank = readBank();
    const fileName = makeExportFileName(new Date());
    downloadText(formatBankAsTxt(bank), fileName);
    if (typeof notice === 'function') {
      notice(`已导出 ${bank.questions.length} 题：${fileName}`, 'success');
    }
  }

  /* ------------------------------------------------------------------ */
  /* 订正模式                                                           */
  /* ------------------------------------------------------------------ */

  function compareCorrectionQuestions(left, right) {
    const leftNumber = parseInt(left && left.number, 10);
    const rightNumber = parseInt(right && right.number, 10);
    if (
      Number.isFinite(leftNumber) &&
      Number.isFinite(rightNumber) &&
      leftNumber !== rightNumber
    ) {
      return leftNumber - rightNumber;
    }
    return 0;
  }

  function updateCorrectionFrame(frameId, questions, sourceUrl) {
    if (!IS_TOP) {
      return;
    }
    const list = [];
    for (const question of questions || []) {
      if (!question || !question.graded || !question.correctAnswerRaw) {
        continue;
      }
      const correctAnswerInfo =
        question.correctAnswerInfo ||
        normalizeAnswerValue(question.correctAnswerRaw, question.options);
      const myAnswerInfo =
        question.myAnswerInfo ||
        normalizeAnswerValue(question.myAnswerRaw, question.options);
      list.push({
        ...question,
        number: question.number || '',
        correctAnswerInfo,
        myAnswerInfo,
        correctAnswer: correctAnswerInfo.value,
        myAnswer: myAnswerInfo.value,
        graded: true
      });
    }
    list.sort(compareCorrectionQuestions);

    if (list.length) {
      correctionFrames.set(frameId, {
        questions: list,
        sourceUrl: sourceUrl || ''
      });
    } else {
      correctionFrames.delete(frameId);
    }

    const merged = new Map();
    for (const frame of correctionFrames.values()) {
      for (const question of frame.questions) {
        merged.set(question.id, question);
      }
    }
    correctionQuestions = Array.from(merged.values()).sort(compareCorrectionQuestions);
    updateUI();
    if (correctionQuestions.length) {
      maybeAutoOpenPanel();
    }
  }

  function updateCorrectionQuestions(questions) {
    updateCorrectionFrame('top', questions, location.href.split('#')[0]);
  }

  function formatCorrectionAnswer(info) {
    if (!info || !info.raw) {
      return '';
    }
    if (info.letters) {
      const text = (info.parts || [])
        .map((part) => oneLine(part.text))
        .filter(Boolean)
        .join('；');
      return text ? `${info.letters} ${text}` : info.letters;
    }
    return oneLine(info.raw);
  }

  function buildCorrectAnswersTxt() {
    const list = correctionQuestions
      .filter((question) => question && question.graded && question.correctAnswerRaw)
      .sort(compareCorrectionQuestions);
    const lines = [];
    list.forEach((question, index) => {
      const number = question.number || String(index + 1);
      const info = question.correctAnswerInfo;
      if (!info || !info.raw) {
        return;
      }
      if (info.letters) {
        const text = (info.parts || [])
          .map((part) => oneLine(part.text))
          .filter(Boolean)
          .join('；');
        lines.push(`${number}.${info.letters}${text ? ' ' + text : ''}`);
      } else {
        lines.push(`${number}. ${oneLine(info.raw)}`);
      }
    });
    return lines.length ? lines.join('\r\n') + '\r\n' : '';
  }

  function buildWrongQuestionsTxt(wrongQuestions) {
    const list = (wrongQuestions || [])
      .filter((question) => question && question.graded)
      .sort(compareCorrectionQuestions);
    const lines = [];
    lines.push('学习通错题订正');
    lines.push(`生成时间：${formatDateTime(new Date())}`);
    lines.push(`来源：${getPageLabel()}`);
    lines.push(`错题数量：${list.length}`);
    lines.push('说明：仅导出本页判错的题目，包含我的答案和正确答案。');
    lines.push('='.repeat(64));
    lines.push('');

    if (!list.length) {
      lines.push('（本页没有错题）');
      return lines.join('\r\n') + '\r\n';
    }

    list.forEach((question, index) => {
      const number = question.number || String(index + 1);
      lines.push(`【第 ${number} 题】${question.type || TYPE_FALLBACK}`);
      lines.push(
        `正确答案：${formatCorrectionAnswer(question.correctAnswerInfo) || '（未识别）'}`
      );
      if (question.hasMyAnswerSlot || question.myAnswerRaw) {
        lines.push(
          `我的答案：${formatCorrectionAnswer(question.myAnswerInfo) || '未作答'}`
        );
      }
      lines.push('题干：');
      for (const stemLine of cleanMultiline(question.stem).split('\n')) {
        lines.push(stemLine);
      }
      const options = Array.isArray(question.options) ? question.options : [];
      if (options.length) {
        lines.push('选项：');
        for (const option of options) {
          lines.push(`${option.key || '?'}. ${option.text || ''}`);
        }
      }
      if (question.analysis) {
        lines.push('答案解析：');
        for (const analysisLine of cleanMultiline(question.analysis).split('\n')) {
          lines.push(analysisLine);
        }
      }
      if (index < list.length - 1) {
        lines.push('');
        lines.push('-'.repeat(52));
        lines.push('');
      }
    });
    return lines.join('\r\n') + '\r\n';
  }

  function exportWrongQuestions() {
    if (!correctionQuestions.length) {
      notice('当前页面没有检测到带正确答案的已批改题目。', 'info');
      return;
    }
    const wrong = correctionQuestions.filter(
      (question) => question.wrong === true && question.graded
    );
    if (!wrong.length) {
      notice('当前页面没有检测到错题。', 'info');
      return;
    }
    const fileName = makeTimestampedFileName('学习通错题', new Date());
    downloadText(buildWrongQuestionsTxt(wrong), fileName);
    notice(`已导出 ${wrong.length} 道错题：${fileName}`, 'success');
  }

  function exportCorrectAnswers() {
    const text = buildCorrectAnswersTxt();
    if (!text) {
      notice('当前页面没有检测到正确答案。', 'info');
      return;
    }
    const fileName = makeTimestampedFileName('正确答案统计', new Date());
    downloadText(text, fileName);
    const count = correctionQuestions.filter(
      (question) => question.graded && question.correctAnswerRaw
    ).length;
    notice(`已统计 ${count} 条正确答案：${fileName}`, 'success');
  }

  /* ------------------------------------------------------------------ */
  /* 文件句柄（File System Access API）                                 */
  /* ------------------------------------------------------------------ */

  const HANDLE_DB_NAME = 'cxqb-handles';
  const HANDLE_STORE_NAME = 'handles';
  const HANDLE_KEY = 'bankDirectory';

  let fileHandle = null;
  let folderHandle = null;
  let folderBankFiles = [];
  let folderListLoading = false;
  let pendingNewBankKey = '';
  let bankOpInFlight = false;
  let fileHandleState = 'none'; // none | unsupported | otherOrigin | prompt | denied | granted | invalid
  let fileLastError = '';
  let fileWriteInFlight = false;
  let pendingFileSync = null;
  let fileSyncTimer = null;

  function openHandleDb() {
    return new Promise((resolve, reject) => {
      if (!IDB_FACTORY) {
        reject(new Error('IndexedDB 不可用'));
        return;
      }
      let request;
      try {
        request = IDB_FACTORY.open(HANDLE_DB_NAME, 1);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(HANDLE_STORE_NAME)) {
          db.createObjectStore(HANDLE_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('打开 IndexedDB 失败'));
      request.onblocked = () => reject(new Error('IndexedDB 被其他页面占用'));
    });
  }

  async function saveFolderHandle(handle) {
    const db = await openHandleDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLE_STORE_NAME, 'readwrite');
      tx.objectStore(HANDLE_STORE_NAME).put(handle, HANDLE_KEY);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('保存文件句柄失败'));
    }).finally(() => db.close());
  }

  async function removeFolderHandle() {
    try {
      const db = await openHandleDb();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(HANDLE_STORE_NAME, 'readwrite');
        tx.objectStore(HANDLE_STORE_NAME).delete(HANDLE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('删除文件句柄失败'));
      }).finally(() => db.close());
    } catch (error) {
      console.warn('[学习通题库] 删除文件句柄失败', error);
    }
  }

  async function loadFolderHandle() {
    if (!IDB_FACTORY) {
      return null;
    }
    const db = await openHandleDb();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(HANDLE_STORE_NAME, 'readonly');
        const request = tx.objectStore(HANDLE_STORE_NAME).get(HANDLE_KEY);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error || new Error('读取文件句柄失败'));
      });
    } finally {
      db.close();
    }
  }

  async function queryHandlePermission(handle) {
    if (!handle || typeof handle.queryPermission !== 'function') {
      return 'granted';
    }
    try {
      return await handle.queryPermission({ mode: 'readwrite' });
    } catch (error) {
      return 'prompt';
    }
  }

  async function requestHandlePermission(handle) {
    if (!handle || typeof handle.requestPermission !== 'function') {
      return 'granted';
    }
    try {
      return await handle.requestPermission({ mode: 'readwrite' });
    } catch (error) {
      return 'denied';
    }
  }

  function fileBadgeText() {
    if (!HAS_FILE_SYSTEM_ACCESS) {
      return '不支持';
    }
    if (fileHandleState === 'invalid') {
      return '已失效';
    }
    if (fileHandleState === 'otherOrigin') {
      return '需重选';
    }
    if (!folderHandle) {
      return '未选择';
    }
    if (fileHandleState === 'granted') {
      return fileLastError ? '写入异常' : '已连接';
    }
    if (fileHandleState === 'prompt' || fileHandleState === 'denied') {
      return '待授权';
    }
    return '未选择';
  }

  function currentBankLabel() {
    return hasActiveBank() ? session.currentFile : '未开始';
  }

  function hasActiveBank() {
    return Boolean(session.currentFile && folderHandle);
  }

  function canRecordToBank() {
    return hasActiveBank() && fileHandleState === 'granted';
  }

  async function ensureCurrentBankFile(requestPermission) {
    if (!hasActiveBank()) {
      return null;
    }

    let folderPermission = await queryHandlePermission(folderHandle);
    if (folderPermission !== 'granted' && requestPermission) {
      folderPermission = await requestHandlePermission(folderHandle);
    }
    if (folderPermission !== 'granted') {
      fileHandleState = folderPermission;
      return null;
    }

    if (!fileHandle || fileHandle.name !== session.currentFile) {
      fileHandle = await folderHandle.getFileHandle(session.currentFile);
    }

    let filePermission = await queryHandlePermission(fileHandle);
    if (filePermission !== 'granted' && requestPermission) {
      filePermission = await requestHandlePermission(fileHandle);
    }
    if (filePermission !== 'granted') {
      fileHandleState = filePermission;
      return null;
    }

    fileHandleState = 'granted';
    return fileHandle;
  }

  async function syncTxtFile(options) {
    const opts = options || {};
    if (!hasActiveBank()) {
      if (opts.manual && typeof notice === 'function') {
        notice('请先新建或选择题库。', 'warn');
      }
      return false;
    }

    if (fileWriteInFlight) {
      pendingFileSync = {
        requestPermission: Boolean(opts.requestPermission),
        manual: Boolean(opts.manual),
        allowEmpty: opts.allowEmpty !== false
      };
      return false;
    }

    fileWriteInFlight = true;
    updateUI();

    try {
      const bank = readBank();
      if (!bank.questions.length && opts.allowEmpty === false) {
        lastBankStamp = bankStamp(bank);
        return false;
      }

      const handle = await ensureCurrentBankFile(Boolean(opts.requestPermission));
      if (!handle) {
        fileLastError = '';
        updateUI();
        if (opts.manual && typeof notice === 'function') {
          notice('需要文件夹写入权限。', 'warn');
        }
        return false;
      }

      const contents = formatBankAsTxt(bank);
      const writable = await handle.createWritable();
      try {
        await writable.write('\ufeff' + contents);
        await writable.close();
      } catch (writeError) {
        try {
          await writable.abort();
        } catch (abortError) {
          // 流已失败或已关闭时忽略 abort 异常
        }
        throw writeError;
      }

      fileHandleState = 'granted';
      fileLastError = '';
      lastBankStamp = bankStamp(bank);
      if (opts.manual && typeof notice === 'function') {
        notice(`已写入 ${bank.questions.length} 题：${session.currentFile}`, 'success');
      }
      return true;
    } catch (error) {
      console.warn('[学习通题库] 写入 TXT 失败', error);
      const errorName = error && error.name ? error.name : '';
      if (errorName === 'NotFoundError') {
        fileHandle = null;
        fileHandleState = 'granted';
        fileLastError = '';
        session.currentFile = '';
        session.currentKey = '';
        session.manualContinue = false;
        writeSession();
        if (typeof notice === 'function') {
          notice('当前题库文件已不存在。', 'error');
        }
      } else if (
        errorName === 'NotAllowedError' ||
        errorName === 'SecurityError' ||
        errorName === 'InvalidStateError'
      ) {
        fileHandleState = 'prompt';
        fileLastError = '';
      } else {
        fileHandleState = 'granted';
        fileLastError =
          error && error.message ? String(error.message).slice(0, 160) : '未知写入错误';
      }
      if (opts.manual && typeof notice === 'function') {
        notice('写入 TXT 失败：' + (error && error.message ? error.message : '未知错误'), 'error');
      }
      return false;
    } finally {
      fileWriteInFlight = false;
      updateUI();
      if (pendingFileSync) {
        const next = pendingFileSync;
        pendingFileSync = null;
        window.setTimeout(() => syncTxtFile(next), 0);
      }
    }
  }

  function bankStamp(bank) {
    return `${bank.questions.length}:${bank.updatedAt}`;
  }

  function scheduleFileSync(delay) {
    if (!IS_TOP || !hasActiveBank() || !settings.autoWrite) {
      return;
    }
    if (fileHandleState !== 'granted') {
      return;
    }
    if (fileSyncTimer) {
      window.clearTimeout(fileSyncTimer);
    }
    fileSyncTimer = window.setTimeout(() => {
      fileSyncTimer = null;
      if (!readSettings().autoWrite || !hasActiveBank()) {
        return;
      }
      syncTxtFile({ requestPermission: false, manual: false, allowEmpty: false });
    }, typeof delay === 'number' ? delay : 1200);
  }

  async function selectFolder() {
    if (!HAS_FILE_SYSTEM_ACCESS) {
      notice('当前浏览器不支持选择文件夹。', 'warn');
      return;
    }
    if (bankOpInFlight) {
      return;
    }
    bankOpInFlight = true;
    try {
      const handle = await DIRECTORY_PICKER({ mode: 'readwrite' });
      await applyFolderHandle(handle);
    } catch (error) {
      if (error && error.name === 'AbortError') {
        return;
      }
      console.warn('[学习通题库] 选择文件夹失败', error);
      notice(
        '选择文件夹失败：' + (error && error.message ? error.message : '未知错误'),
        'error'
      );
    } finally {
      bankOpInFlight = false;
      updateUI();
    }
  }

  async function applyFolderHandle(handle) {
    if (!handle) {
      return;
    }
    const previous = folderHandle;
    let sameFolder = false;
    if (previous && typeof previous.isSameEntry === 'function') {
      try {
        sameFolder = await previous.isSameEntry(handle);
      } catch (error) {
        sameFolder = false;
      }
    }

    if (session.currentFile && !sameFolder) {
      if (previous) {
        const saved = await syncTxtFile({
          requestPermission: true,
          manual: false,
          allowEmpty: true
        });
        if (!saved) {
          notice('当前题库未保存，未更换文件夹。', 'error');
          return;
        }
      }
      session.currentFile = '';
      session.currentKey = '';
      session.manualContinue = false;
      session.dismissedKey = '';
      writeSession();
      fileHandle = null;
      store.set(BANK_KEY, makeEmptyBank());
      sessionStartCount = 0;
      lastBankStamp = '';
    }

    folderHandle = handle;
    fileHandleState = await queryHandlePermission(handle);
    if (fileHandleState !== 'granted') {
      fileHandleState = await requestHandlePermission(handle);
    }
    fileLastError = '';
    try {
      await saveFolderHandle(handle);
    } catch (error) {
      console.warn('[学习通题库] 无法持久保存文件夹授权', error);
    }
    settings.folderOrigin = location.origin;
    settings.folderName = handle.name;
    writeSettings(settings);

    updateUI();
    if (fileHandleState === 'granted') {
      await refreshBankFiles();
      if (session.currentFile) {
        try {
          fileHandle = await folderHandle.getFileHandle(session.currentFile);
        } catch (error) {
          fileHandle = null;
          session.currentFile = '';
          session.currentKey = '';
          session.manualContinue = false;
          writeSession();
        }
      }
    }
    maybeCheckAssessmentSession();
    updateUI();
  }

  async function restoreFolderHandle() {
    if (!HAS_FILE_SYSTEM_ACCESS || !IDB_FACTORY) {
      fileHandleState = HAS_FILE_SYSTEM_ACCESS ? 'none' : 'unsupported';
      updateUI();
      maybeCheckAssessmentSession();
      return;
    }
    try {
      const handle = await loadFolderHandle();
      if (!handle) {
        fileHandleState =
          settings.folderOrigin && settings.folderOrigin !== location.origin
            ? 'otherOrigin'
            : 'none';
        updateUI();
        maybeCheckAssessmentSession();
        return;
      }
      if (settings.folderOrigin && settings.folderOrigin !== location.origin) {
        folderHandle = null;
        fileHandleState = 'otherOrigin';
        updateUI();
        maybeCheckAssessmentSession();
        return;
      }
      folderHandle = handle;
      fileHandleState = await queryHandlePermission(handle);
      fileLastError = '';
      if (fileHandleState === 'granted') {
        await refreshBankFiles();
        if (session.currentFile) {
          try {
            fileHandle = await folderHandle.getFileHandle(session.currentFile);
          } catch (error) {
            fileHandle = null;
            session.currentFile = '';
            session.currentKey = '';
            session.manualContinue = false;
            writeSession();
          }
        }
      }
      updateUI();
      maybeCheckAssessmentSession();
    } catch (error) {
      console.warn('[学习通题库] 恢复文件夹句柄失败', error);
      fileHandleState = 'none';
      updateUI();
      maybeCheckAssessmentSession();
    }
  }

  function assessmentKeyFromUrl(url) {
    try {
      const parsed = new URL(url, location.href);
      const hashParams = (() => {
        const hash = parsed.hash || '';
        if (!hash || hash.indexOf('=') < 0) {
          return null;
        }
        try {
          return new URLSearchParams(hash.replace(/^#/, ''));
        } catch (error) {
          return null;
        }
      })();
      const getAny = (keys) => {
        for (const key of keys) {
          const value = parsed.searchParams.get(key);
          if (value) {
            return value;
          }
          if (hashParams) {
            const hashValue = hashParams.get(key);
            if (hashValue) {
              return hashValue;
            }
          }
        }
        return '';
      };

      const courseId = getAny(['courseId', 'courseid']);
      const workId = getAny(['workId', 'workid']);
      const examId = getAny(['examId', 'examid']);
      const testId = getAny(['testId', 'testid']);
      const testType = getAny(['testType', 'testtype']);
      if (workId) {
        return `work|${parsed.hostname}|${courseId}|${workId}|${testType}`;
      }
      if (examId) {
        return `exam|${parsed.hostname}|${courseId}|${examId}`;
      }
      if (testId) {
        return `test|${parsed.hostname}|${courseId}|${testId}|${testType}`;
      }
      if (/work|exam|test/i.test(parsed.pathname)) {
        const fallbackId = getAny(['id', 'knowledgeId', 'chapterId']);
        return `${parsed.hostname}|${parsed.pathname}|${courseId}|${fallbackId}`;
      }
    } catch (error) {
      return '';
    }
    return '';
  }

  function getCurrentAssessmentKey() {
    try {
      for (const doc of getAccessibleDocuments(document)) {
        let url = '';
        try {
          url = doc.location.href;
        } catch (error) {
          url = '';
        }
        if (!url) {
          continue;
        }
        const key = assessmentKeyFromUrl(url);
        if (key) {
          return key;
        }
      }
    } catch (error) {
      // 忽略无法访问的 frame
    }
    return lastRemoteAssessmentKey;
  }

  function noteFrameAssessmentUrl(url) {
    const key = assessmentKeyFromUrl(url);
    if (!key) {
      return;
    }
    lastRemoteAssessmentKey = key;
    window.setTimeout(() => maybeCheckAssessmentSession(), 0);
  }

  async function refreshBankFiles() {
    if (!folderHandle || fileHandleState !== 'granted') {
      folderBankFiles = [];
      renderBankSelect();
      return;
    }
    if (folderListLoading) {
      return;
    }
    folderListLoading = true;
    try {
      const files = [];
      for await (const [name, handle] of folderHandle.entries()) {
        if (handle.kind !== 'file' || !/\.txt$/i.test(name)) {
          continue;
        }
        try {
          const file = await handle.getFile();
          const header = (await file.slice(0, 80).text()).replace(/^\uFEFF/, '');
          if (_startsWithBankHeader(header)) {
            files.push({ name, handle });
          }
        } catch (error) {
          // 单个文件读取失败时跳过
        }
      }
      files.sort((left, right) => left.name.localeCompare(right.name, 'zh-CN'));
      folderBankFiles = files;
    } catch (error) {
      console.warn('[学习通题库] 读取题库文件列表失败', error);
      folderBankFiles = [];
    } finally {
      folderListLoading = false;
      renderBankSelect();
      updateUI();
    }
  }

  function _startsWithBankHeader(text) {
    return text.startsWith('学习通题库');
  }

  function renderBankSelect() {
    if (!ui) {
      return;
    }
    const select = ui.bankSelect;
    const files = folderBankFiles.filter((item) => item.name !== session.currentFile);
    select.replaceChildren();
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '选择题库…';
    select.appendChild(placeholder);
    for (const file of files) {
      const option = document.createElement('option');
      option.value = file.name;
      option.textContent = file.name;
      select.appendChild(option);
    }
    select.disabled =
      !folderHandle ||
      fileHandleState !== 'granted' ||
      bankOpInFlight ||
      files.length === 0;
  }

  function findBankFileEntry(name) {
    return folderBankFiles.find((item) => item.name === name) || null;
  }

  async function activateBankFile(fileName) {
    if (!folderHandle || fileHandleState !== 'granted' || bankOpInFlight) {
      return false;
    }
    const entry = findBankFileEntry(fileName);
    if (!entry) {
      notice('题库不存在。', 'warn');
      return false;
    }
    if (session.currentFile && session.currentFile !== fileName) {
      const saved = await syncTxtFile({
        requestPermission: false,
        manual: false,
        allowEmpty: true
      });
      if (!saved) {
        notice('当前题库未保存，未切换。', 'error');
        return false;
      }
    }

    bankOpInFlight = true;
    renderBankSelect();
    try {
      const file = await entry.handle.getFile();
      const parsed = parseBankFromTxt(await file.text());
      if (!parsed) {
        notice('无法读取该题库文件。', 'error');
        return false;
      }
      if (!store.set(BANK_KEY, parsed)) {
        notice('切换题库失败。', 'error');
        return false;
      }
      session.currentFile = fileName;
      session.currentKey = getCurrentAssessmentKey();
      session.manualContinue = true;
      session.dismissedKey = '';
      writeSession();
      fileHandle = entry.handle;
      fileHandleState = 'granted';
      sessionStartCount = parsed.questions.length;
      lastBankStamp = bankStamp(parsed);
      hideNewBankForm();
      updateUI();
      scheduleScan(200);
      notice(`已打开：${fileName}`, 'success');
      return true;
    } catch (error) {
      console.warn('[学习通题库] 读取题库失败', error);
      notice('读取题库失败：' + (error && error.message ? error.message : '未知错误'), 'error');
      return false;
    } finally {
      bankOpInFlight = false;
      renderBankSelect();
      updateUI();
    }
  }

  function sanitizeBankBaseName(value) {
    return oneLine(value)
      .replace(/\.txt$/i, '')
      .replace(/[\\/:*?"<>|]/g, '-')
      .replace(/^\.+|\.+$/g, '')
      .slice(0, 60)
      .trim();
  }

  function normalizeBankFileName(value) {
    let base = sanitizeBankBaseName(value);
    if (!base) {
      base = '学习通题库';
    }
    return `${base}.txt`;
  }

  function suggestedBankName() {
    let base = sanitizeBankBaseName(getPageLabel() || document.title || '学习通题库');
    if (!base) {
      base = '学习通题库';
    }
    const names = new Set(folderBankFiles.map((item) => item.name));
    let name = `${base}.txt`;
    let index = 2;
    while (names.has(name)) {
      name = `${base}-${index}.txt`;
      index += 1;
    }
    return name;
  }

  function hideNewBankForm() {
    pendingNewBankKey = '';
    if (ui && ui.newBankForm) {
      ui.newBankForm.hidden = true;
    }
  }

  function showNewBankForm(forcePrefill) {
    if (!ui) {
      return;
    }
    openPanel('bank');
    if (!folderHandle) {
      noticeNewBankPending('请先选择文件夹。');
      return;
    }
    if (fileHandleState !== 'granted') {
      noticeNewBankPending('请先授权文件夹。');
      return;
    }
    ui.newBankForm.hidden = false;
    if (forcePrefill || !ui.newBankName.value.trim()) {
      ui.newBankName.value = suggestedBankName();
    }
    window.setTimeout(() => {
      if (ui && !ui.newBankForm.hidden) {
        ui.newBankName.focus();
        ui.newBankName.select();
      }
    }, 0);
  }

  async function createNewBankFile(value) {
    if (!folderHandle || fileHandleState !== 'granted' || bankOpInFlight) {
      return false;
    }
    const fileName = normalizeBankFileName(value);
    let exists = false;
    try {
      await folderHandle.getFileHandle(fileName);
      exists = true;
    } catch (error) {
      if (!error || error.name !== 'NotFoundError') {
        notice('新建题库失败：' + (error && error.message ? error.message : '未知错误'), 'error');
        return false;
      }
    }
    if (exists) {
      notice(`已存在同名题库：${fileName}`, 'warn');
      return false;
    }

    if (session.currentFile) {
      const saved = await syncTxtFile({
        requestPermission: false,
        manual: false,
        allowEmpty: true
      });
      if (!saved) {
        notice('当前题库未保存，未新建。', 'error');
        return false;
      }
    }

    bankOpInFlight = true;
    renderBankSelect();
    try {
      const handle = await folderHandle.getFileHandle(fileName, { create: true });
      session.currentFile = fileName;
      session.currentKey = getCurrentAssessmentKey();
      session.manualContinue = false;
      session.dismissedKey = '';
      writeSession();
      fileHandle = handle;
      fileHandleState = 'granted';
      fileLastError = '';
      store.set(BANK_KEY, makeEmptyBank());
      sessionStartCount = 0;
      lastBankStamp = '';
      hideNewBankForm();
      await syncTxtFile({
        requestPermission: false,
        manual: false,
        allowEmpty: true
      });
      await refreshBankFiles();
      updateUI();
      scheduleScan(100);
      notice(`已新建：${fileName}`, 'success');
      return true;
    } catch (error) {
      console.warn('[学习通题库] 新建题库失败', error);
      notice('新建题库失败：' + (error && error.message ? error.message : '未知错误'), 'error');
      return false;
    } finally {
      bankOpInFlight = false;
      renderBankSelect();
      updateUI();
    }
  }

  async function endCurrentBank(options) {
    const opts = options || {};
    if (!session.currentFile) {
      return true;
    }
    const saved = await syncTxtFile({
      requestPermission: Boolean(opts.requestPermission),
      manual: false,
      allowEmpty: true
    });
    if (!saved) {
      if (!opts.silent) {
        notice('保存失败，未结束。', 'error');
      }
      return false;
    }
    const oldKey = session.currentKey;
    session.currentFile = '';
    session.currentKey = '';
    session.manualContinue = false;
    session.dismissedKey = opts.forNewAssessment
      ? ''
      : (getCurrentAssessmentKey() || oldKey);
    writeSession();
    fileHandle = null;
    store.set(BANK_KEY, makeEmptyBank());
    sessionStartCount = 0;
    lastBankStamp = '';
    pendingNewBankKey = '';
    hideNewBankForm();
    renderBankSelect();
    updateUI();
    if (!opts.silent) {
      notice('已结束记录。', 'info');
    }
    return true;
  }

  function noticeNewBankPending(message) {
    if (!pendingNewBankKey || lastNewBankNoticeKey === pendingNewBankKey) {
      return;
    }
    lastNewBankNoticeKey = pendingNewBankKey;
    notice(message, 'warn');
  }

  async function promptNewBankForAssessment(key) {
    pendingNewBankKey = key;
    if (!ui) {
      return;
    }
    if (!folderHandle) {
      openPanel('bank');
      noticeNewBankPending('请先选择文件夹。');
      return;
    }
    if (fileHandleState !== 'granted') {
      openPanel('bank');
      noticeNewBankPending('请先授权文件夹。');
      return;
    }
    openPanel('bank');
    showNewBankForm(true);
  }

  async function maybeCheckAssessmentSession() {
    if (!IS_TOP || !ui || sessionCheckInFlight) {
      return;
    }
    sessionCheckInFlight = true;
    try {
      const key = getCurrentAssessmentKey();
      if (!key) {
        return;
      }

      if (session.currentFile) {
        if (session.manualContinue) {
          return;
        }
        if (!session.currentKey) {
          session.currentKey = key;
          writeSession();
          return;
        }
        if (session.currentKey === key) {
          return;
        }
        if (!folderHandle || fileHandleState !== 'granted') {
          pendingNewBankKey = key;
          openPanel('bank');
          noticeNewBankPending('请先授权文件夹。');
          return;
        }
        const ended = await endCurrentBank({
          forNewAssessment: true,
          silent: true
        });
        if (ended) {
          await promptNewBankForAssessment(key);
        } else {
          pendingNewBankKey = key;
          openPanel('bank');
          noticeNewBankPending('当前题库未保存。');
        }
        return;
      }

      if (session.dismissedKey === key) {
        return;
      }
      if (pendingNewBankKey === key && ui && !ui.newBankForm.hidden) {
        return;
      }
      await promptNewBankForAssessment(key);
    } finally {
      sessionCheckInFlight = false;
    }
  }

  /* ------------------------------------------------------------------ */
  /* UI                                                                 */
  /* ------------------------------------------------------------------ */

  let ui = null;
  let lastScanFound = 0;
  let sessionStartCount = 0;
  let correctionQuestions = [];
  const correctionFrames = new Map();
  let autoOpenedPanel = false;
  let activeTab = 'bank';
  let lastRemoteAssessmentKey = '';
  let lastNewBankNoticeKey = '';
  let sessionCheckInFlight = false;
  let noticeTimer = null;
  let scanTimer = null;
  let scanInFlight = false;
  let observer = null;
  let lastHref = location.href;

  const UI_CSS = `
    :host {
      all: initial;
      position: fixed;
      right: 16px;
      bottom: 16px;
      z-index: 2147483647;
      display: block;
      pointer-events: none;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
      color-scheme: light;
    }
    *, *::before, *::after { box-sizing: border-box; }
    [hidden] { display: none !important; }
    .cxqb-wrap {
      position: relative;
      display: flex;
      align-items: flex-end;
      justify-content: flex-end;
      pointer-events: none;
    }
    .launcher {
      display: inline-flex;
      align-items: center;
      gap: 8px;
      border: 1px solid rgba(255,255,255,.18);
      border-radius: 999px;
      padding: 9px 14px 9px 12px;
      background: #0f172a;
      color: #f8fafc;
      box-shadow: 0 12px 30px rgba(15,23,42,.28), 0 2px 5px rgba(15,23,42,.2);
      font: 600 13px/1 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      cursor: pointer;
      pointer-events: auto;
      transition: transform .16s ease, box-shadow .16s ease;
    }
    .launcher:hover { transform: translateY(-2px); box-shadow: 0 16px 34px rgba(15,23,42,.34); }
    .launcher:focus-visible { outline: 3px solid #99f6e4; outline-offset: 2px; }
    .launcher-dot {
      width: 8px; height: 8px; border-radius: 50%;
      background: #2dd4bf;
      box-shadow: 0 0 0 3px rgba(45,212,191,.16);
    }
    .launcher-count {
      min-width: 22px; padding: 2px 6px; border-radius: 999px;
      background: rgba(255,255,255,.14);
      color: #ccfbf1; text-align: center; font-variant-numeric: tabular-nums;
    }
    .panel {
      position: absolute;
      right: 0; bottom: 0;
      width: min(356px, calc(100vw - 32px));
      height: min(760px, calc(100vh - 24px));
      max-height: min(760px, calc(100vh - 24px));
      overflow: hidden;
      display: flex;
      flex-direction: column;
      border: 1px solid rgba(15,23,42,.1);
      border-radius: 22px;
      background: #fff;
      pointer-events: auto;
      box-shadow: 0 28px 70px rgba(15,23,42,.3), 0 3px 8px rgba(15,23,42,.12);
      animation: cxqb-rise .18s ease-out;
    }
    @keyframes cxqb-rise {
      from { opacity: .2; transform: translateY(8px) scale(.985); }
      to { opacity: 1; transform: translateY(0) scale(1); }
    }
    .panel-head {
      flex: none;
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 12px;
      padding: 16px 18px 14px;
      color: #f8fafc;
      background:
        radial-gradient(120% 120% at 100% 0%, rgba(45,212,191,.28), transparent 45%),
        linear-gradient(135deg, #0f2742 0%, #122e47 55%, #0f3a42 100%);
    }
    .eyebrow {
      margin-bottom: 5px;
      color: #99f6e4;
      font-size: 10px;
      font-weight: 700;
      letter-spacing: .14em;
      text-transform: uppercase;
    }
    .panel-head h2 { margin: 0; font-size: 18px; line-height: 1.2; letter-spacing: -.01em; }
    .collapse {
      flex: none;
      width: 28px; height: 28px; border-radius: 8px;
      border: 1px solid rgba(255,255,255,.18);
      background: rgba(255,255,255,.08);
      color: #e2e8f0; font-size: 18px; line-height: 1;
      cursor: pointer;
    }
    .collapse:hover { background: rgba(255,255,255,.16); }
    .collapse:focus-visible { outline: 2px solid #99f6e4; outline-offset: 2px; }
    .tab-bar {
      flex: none;
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
      padding: 9px 12px;
      background: #f8fafc;
      border-bottom: 1px solid #e2e8f0;
    }
    .tab {
      display: inline-flex; align-items: center; justify-content: center; gap: 6px;
      min-height: 36px;
      padding: 8px 8px;
      border: 0; border-radius: 11px;
      background: transparent;
      color: #64748b;
      font: 700 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      cursor: pointer;
      transition: background .14s ease, color .14s ease, box-shadow .14s ease;
    }
    .tab:hover { color: #0f172a; background: #eef2f7; }
    .tab.is-active { color: #0f172a; background: #fff; box-shadow: 0 1px 3px rgba(15,23,42,.12); }
    .tab:focus-visible { outline: 2px solid #14b8a6; outline-offset: 2px; }
    .tab-badge {
      min-width: 18px; padding: 1px 5px; border-radius: 999px;
      background: #be123c; color: #fff;
      font-size: 10px; line-height: 1.3; font-variant-numeric: tabular-nums;
    }
    .panel-body {
      flex: 1 1 auto;
      min-height: 0;
      overflow-y: auto;
      display: flex;
      flex-direction: column;
      padding: 16px 18px;
      background: #fff;
    }
    .panel-body > * { flex: none; }
    .stats {
      display: grid; grid-template-columns: 1fr 1fr; gap: 10px;
      margin-bottom: 14px;
    }
    .stat {
      display: flex; flex-direction: column; gap: 2px;
      padding: 12px 13px;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      background: #f8fafc;
    }
    .stat strong { font-size: 22px; line-height: 1.1; color: #0f172a; font-variant-numeric: tabular-nums; }
    .stat span { color: #64748b; font-size: 11px; }
    .status {
      display: flex; align-items: flex-start; gap: 8px;
      min-height: 36px;
      margin-bottom: 14px;
      padding: 10px 12px;
      border-radius: 12px;
      background: #f8fafc;
      color: #475569;
      font-size: 12px;
      line-height: 1.45;
    }
    .status-dot {
      flex: none; width: 7px; height: 7px; margin-top: 4px; border-radius: 50%;
      background: #94a3b8;
    }
    .status-dot.ok { background: #14b8a6; box-shadow: 0 0 0 3px rgba(20,184,166,.12); }
    .status-dot.warn { background: #f59e0b; box-shadow: 0 0 0 3px rgba(245,158,11,.12); }
    .status-dot.error { background: #ef4444; box-shadow: 0 0 0 3px rgba(239,68,68,.12); }
    .correction-card {
      margin-bottom: 14px;
      padding: 13px;
      border: 1px solid #fecaca;
      border-radius: 14px;
      background:
        radial-gradient(120% 100% at 100% 0%, rgba(254,202,202,.45), transparent 60%),
        linear-gradient(135deg, #fff7ed 0%, #fff1f2 100%);
    }
    .correction-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .correction-title { color: #9a3412; font-size: 12px; font-weight: 800; letter-spacing: .02em; }
    .correction-badge {
      flex: none;
      padding: 3px 7px;
      border-radius: 999px;
      background: #fee2e2;
      color: #991b1b;
      font-size: 10px;
      font-weight: 700;
    }
    .correction-stats { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin: 9px 0; }
    .correction-stat {
      display: flex; align-items: baseline; justify-content: space-between; gap: 6px;
      padding: 7px 9px;
      border: 1px solid rgba(251,146,60,.2);
      border-radius: 9px;
      background: rgba(255,255,255,.72);
    }
    .correction-stat span { color: #9a3412; font-size: 10.5px; }
    .correction-stat strong { color: #7c2d12; font-size: 16px; line-height: 1.1; font-variant-numeric: tabular-nums; }
    .correction-actions { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
    .btn.correction-wrong { background: #be123c; border-color: #be123c; color: #fff; }
    .btn.correction-wrong:hover:not(:disabled) { background: #9f1239; border-color: #9f1239; }
    .btn.correction-answer { background: #fff; border-color: #d97706; color: #92400e; }
    .btn.correction-answer:hover:not(:disabled) { background: #fffbeb; border-color: #b45309; }
    .correction-hint { margin-top: 8px; color: #9a3412; font-size: 10px; line-height: 1.45; }
    .correction-page-head {
      display: flex; align-items: flex-start; justify-content: space-between; gap: 10px;
      margin-bottom: 8px;
    }
    .correction-page-eyebrow {
      margin-bottom: 4px;
      color: #c2410c; font-size: 10px; font-weight: 800;
      letter-spacing: .12em;
    }
    .correction-page-title {
      margin: 0; color: #7c2d12;
      font-size: 18px; line-height: 1.2; letter-spacing: -.01em;
    }
    .correction-lead {
      margin: 0 0 12px;
      color: #64748b; font-size: 11.5px; line-height: 1.55;
    }
    .correction-empty {
      margin-bottom: 14px;
      padding: 20px 14px;
      border: 1px dashed #fecaca;
      border-radius: 14px;
      background: #fff7ed;
      color: #9a3412;
      font-size: 12px;
      line-height: 1.55;
      text-align: center;
    }
    .correction-tools { margin-top: 10px; margin-bottom: 14px; grid-template-columns: 1fr; }
    .correction-foot {
      margin-top: auto; padding-top: 10px;
      border-top: 1px solid #fee2e2;
      color: #9a3412; font-size: 10px; line-height: 1.5;
    }
    .btn-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px 8px; }
    .btn {
      min-height: 38px;
      padding: 9px 12px;
      border: 1px solid #cbd5e1;
      border-radius: 11px;
      background: #fff;
      color: #1e293b;
      font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
      cursor: pointer;
      transition: background .14s ease, border-color .14s ease, transform .14s ease;
    }
    .btn:hover:not(:disabled) { background: #f8fafc; border-color: #94a3b8; }
    .btn:active:not(:disabled) { transform: translateY(1px); }
    .btn:focus-visible { outline: 2px solid #14b8a6; outline-offset: 2px; }
    .btn:disabled { opacity: .45; cursor: not-allowed; }
    .btn.primary { background: #0f766e; border-color: #0f766e; color: #fff; }
    .btn.primary:hover:not(:disabled) { background: #115e59; border-color: #115e59; }
    .file-card {
      margin: 14px 0;
      padding: 14px;
      border: 1px solid #e2e8f0;
      border-radius: 14px;
      background: #f8fafc;
    }
    .file-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .file-title {
      min-width: 0;
      overflow: hidden;
      color: #334155;
      font-size: 12px;
      font-weight: 700;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .file-badge {
      flex: none;
      padding: 3px 7px;
      border-radius: 999px;
      background: #e2e8f0;
      color: #475569;
      font-size: 10px;
      font-weight: 700;
    }
    .file-badge.ok { background: #ccfbf1; color: #0f766e; }
    .file-badge.warn { background: #fef3c7; color: #92400e; }
    .file-badge.error { background: #fee2e2; color: #991b1b; }
    .file-desc { margin: 6px 0 10px; color: #64748b; font-size: 11px; line-height: 1.5; overflow-wrap: anywhere; }
    .bank-current {
      display: flex; align-items: center; justify-content: space-between; gap: 8px;
      margin-top: 10px;
      padding: 8px 10px;
      border: 1px solid #e2e8f0;
      border-radius: 10px;
      background: #fff;
      color: #64748b;
      font-size: 11px;
      line-height: 1.35;
    }
    .bank-current strong {
      min-width: 0;
      overflow: hidden;
      color: #0f172a;
      font-size: 11.5px;
      font-weight: 700;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .bank-select-row { margin-top: 10px; }
    .file-card > .btn-grid { margin-top: 10px; }
    .bank-select-row select {
      width: 100%;
      min-height: 36px;
      padding: 8px 10px;
      border: 1px solid #cbd5e1;
      border-radius: 10px;
      background: #fff;
      color: #334155;
      font: 600 11.5px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    }
    .bank-select-row select:focus-visible { outline: 2px solid #14b8a6; outline-offset: 1px; }
    .bank-select-row select:disabled { opacity: .55; }
    .new-bank-form {
      margin-top: 10px;
      padding: 10px;
      border: 1px solid #99f6e4;
      border-radius: 11px;
      background: #f0fdfa;
    }
    .new-bank-form input {
      width: 100%;
      min-height: 36px;
      padding: 8px 10px;
      border: 1px solid #99f6e4;
      border-radius: 9px;
      background: #fff;
      color: #0f172a;
      font: 600 12px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
    }
    .new-bank-form input:focus-visible { outline: 2px solid #14b8a6; outline-offset: 1px; }
    .new-bank-actions { display: flex; justify-content: flex-end; gap: 6px; margin-top: 6px; }
    .new-bank-actions .btn { min-height: 30px; padding: 6px 10px; }
    .switch {
      display: flex; align-items: center; gap: 10px;
      margin-top: 10px;
      color: #334155;
      font-size: 12px;
      line-height: 1.35;
      cursor: pointer;
    }
    .switch input {
      position: absolute;
      width: 1px; height: 1px;
      opacity: 0;
      pointer-events: none;
    }
    .switch .track {
      flex: none;
      position: relative;
      width: 34px; height: 20px; border-radius: 999px;
      background: #cbd5e1;
      transition: background .16s ease;
    }
    .switch .track::after {
      content: "";
      position: absolute; top: 2px; left: 2px;
      width: 16px; height: 16px; border-radius: 50%;
      background: #fff;
      box-shadow: 0 1px 3px rgba(15,23,42,.22);
      transition: transform .16s ease;
    }
    .switch input:checked + .track { background: #0f766e; }
    .switch input:checked + .track::after { transform: translateX(14px); }
    .switch input:focus-visible + .track { outline: 3px solid rgba(20,184,166,.35); outline-offset: 2px; }
    .switch input:disabled + .track { opacity: .45; }
    .notice {
      margin-top: 10px;
      padding: 9px 10px;
      border-radius: 9px;
      font-size: 11px;
      line-height: 1.45;
      background: #ecfeff;
      color: #155e75;
      word-break: break-word;
    }
    .notice[data-tone="warn"] { background: #fffbeb; color: #92400e; }
    .notice[data-tone="error"] { background: #fef2f2; color: #991b1b; }
    .notice[data-tone="success"] { background: #ecfdf5; color: #166534; }
    .panel-stage {
      position: relative;
      flex: 1 1 auto;
      min-height: 0;
      display: flex;
      flex-direction: column;
    }
    .panel-stage > .panel-body { flex: 1 1 auto; min-height: 0; }
    .notice.global-notice {
      position: absolute;
      left: 14px; right: 14px; bottom: 56px;
      z-index: 5;
      margin: 0;
      box-shadow: 0 10px 26px rgba(15,23,42,.16);
    }
    .recent { margin-top: 14px; margin-bottom: 14px; border-top: 1px solid #e2e8f0; padding-top: 12px; }
    .recent summary {
      color: #64748b; font-size: 11px; font-weight: 600;
      cursor: pointer; user-select: none;
    }
    .recent-list { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
    .recent-item {
      display: flex; align-items: flex-start; gap: 7px;
      padding: 7px 8px;
      border-radius: 8px;
      background: #f8fafc;
      color: #475569;
      font-size: 11px;
      line-height: 1.45;
    }
    .recent-type { flex: none; color: #0f766e; font-weight: 700; }
    .recent-stem { min-width: 0; overflow-wrap: anywhere; }
    .recent-empty { color: #94a3b8; font-size: 11px; }
    .panel-foot {
      display: flex; align-items: center; justify-content: space-between; gap: 10px;
      margin-top: auto; padding-top: 11px;
      border-top: 1px solid #e2e8f0;
      color: #94a3b8; font-size: 10px; line-height: 1.4;
    }
    .link {
      flex: none;
      border: 0; background: transparent; padding: 0;
      color: #0f766e; font-family: inherit; font-size: 11px; font-weight: 600; line-height: 1.2;
      cursor: pointer;
    }
    .link:hover { text-decoration: underline; }
    .link.danger { color: #b91c1c; }
    .link:focus-visible { outline: 2px solid #14b8a6; outline-offset: 2px; }
    @media (prefers-reduced-motion: reduce) {
      .panel, .launcher, .btn, .switch .track, .switch .track::after { animation: none; transition: none; }
    }
    @media print { .cxqb-wrap, .launcher, .panel { display: none !important; } }
  `;

  const UI_HTML = `
    <div class="cxqb-wrap">
      <button class="launcher" id="cxqb-launcher" type="button" title="打开学习通题库面板">
        <span class="launcher-dot"></span>
        <span>题库</span>
        <span class="launcher-count" id="cxqb-launcher-count">0</span>
      </button>
      <section class="panel" id="cxqb-panel" aria-label="学习通题库记录器" hidden>
        <header class="panel-head">
          <div>
            <div class="eyebrow">本地工具</div>
            <h2>学习通题库</h2>
          </div>
          <button class="collapse" id="cxqb-collapse" type="button" aria-label="收起面板">×</button>
        </header>
        <nav class="tab-bar" id="cxqb-tabs" role="tablist" aria-label="功能页">
          <button class="tab is-active" id="cxqb-tab-bank" type="button" role="tab" aria-selected="true" aria-controls="cxqb-page-bank" tabindex="0">题库</button>
          <button class="tab" id="cxqb-tab-correction" type="button" role="tab" aria-selected="false" aria-controls="cxqb-page-correction" tabindex="-1">
            <span>错题订正</span>
            <span class="tab-badge" id="cxqb-tab-corr-badge" hidden></span>
          </button>
        </nav>
        <div class="panel-stage">
          <div class="notice global-notice" id="cxqb-notice" role="status" hidden></div>
          <div class="panel-body" id="cxqb-page-bank" role="tabpanel" aria-labelledby="cxqb-tab-bank">
          <div class="stats">
            <div class="stat"><strong id="cxqb-total">0</strong><span>题库总数</span></div>
            <div class="stat"><strong id="cxqb-added">0</strong><span>本次新增</span></div>
          </div>
          <div class="status">
            <span class="status-dot" id="cxqb-status-dot"></span>
            <span id="cxqb-status">正在监听页面…</span>
          </div>
          <div class="btn-grid">
            <button class="btn primary" id="cxqb-scan" type="button">扫描本页</button>
            <button class="btn" id="cxqb-export" type="button">导出 TXT</button>
          </div>
          <div class="file-card">
            <div class="file-head">
              <span class="file-title" id="cxqb-folder-title">题库文件夹</span>
              <span class="file-badge" id="cxqb-file-badge">未选择</span>
            </div>
            <div class="bank-current">
              <span>当前题库</span>
              <strong id="cxqb-current-bank">未开始</strong>
            </div>
            <div class="bank-select-row">
              <select id="cxqb-bank-select" aria-label="选择题库">
                <option value="">选择题库…</option>
              </select>
            </div>
            <div class="new-bank-form" id="cxqb-new-bank-form" hidden>
              <input id="cxqb-new-bank-name" type="text" maxlength="80" placeholder="题库文件名" aria-label="新题库文件名">
              <div class="new-bank-actions">
                <button class="btn" id="cxqb-new-bank-cancel" type="button">取消</button>
                <button class="btn primary" id="cxqb-new-bank-create" type="button">创建</button>
              </div>
            </div>
            <div class="btn-grid">
              <button class="btn" id="cxqb-folder-pick" type="button">选择文件夹</button>
              <button class="btn" id="cxqb-new-bank" type="button">新建题库</button>
              <button class="btn" id="cxqb-end-bank" type="button">结束记录</button>
              <button class="btn" id="cxqb-sync" type="button">立即同步</button>
            </div>
          </div>
          <label class="switch">
            <input id="cxqb-auto-capture" type="checkbox">
            <span class="track"></span>
            <span>自动记录页面上的新题目</span>
          </label>
          <label class="switch">
            <input id="cxqb-auto-write" type="checkbox">
            <span class="track"></span>
            <span>自动写入当前题库</span>
          </label>
          <details class="recent">
            <summary>最近收录</summary>
            <div class="recent-list" id="cxqb-recent"></div>
          </details>
          <div class="panel-foot">
            <span>只采集题干与选项，不自动作答。</span>
            <button class="link danger" id="cxqb-clear" type="button">清空当前题库</button>
          </div>
        </div>
        <div class="panel-body" id="cxqb-page-correction" role="tabpanel" aria-labelledby="cxqb-tab-correction" hidden>
          <div class="correction-page-head">
            <div>
              <div class="correction-page-eyebrow">当前批改页</div>
              <h3 class="correction-page-title">错题订正</h3>
            </div>
            <span class="correction-badge" id="cxqb-corr-count">已识别 0 题</span>
          </div>
          <div class="correction-card" id="cxqb-corr-card" hidden>
            <div class="correction-stats">
              <div class="correction-stat"><span>已批改</span><strong id="cxqb-corr-graded">0</strong></div>
              <div class="correction-stat"><span>错题</span><strong id="cxqb-corr-wrong">0</strong></div>
            </div>
            <div class="correction-actions">
              <button class="btn correction-wrong" id="cxqb-corr-wrong-btn" type="button" title="导出本页错题 TXT">导出错题</button>
              <button class="btn correction-answer" id="cxqb-corr-answer-btn" type="button" title="下载正确答案统计 TXT（题号.选项 选项文本）">统计正确答案</button>
            </div>
          </div>
          <div class="correction-empty" id="cxqb-corr-empty">当前页面还没有识别到批改答案。打开已批改的页面，或点击下方“扫描本页”。</div>
          <div class="btn-grid correction-tools">
            <button class="btn" id="cxqb-corr-rescan" type="button">扫描本页</button>
          </div>
          <div class="correction-foot">只处理当前页面，不会写入题库</div>
        </div>
        </div>
      </section>
    </div>
  `;

  function createUI() {
    if (!IS_TOP || document.getElementById(UI_HOST_ID)) {
      return;
    }

    const host = document.createElement('div');
    host.id = UI_HOST_ID;
    host.style.cssText =
      'all: initial; position: fixed; right: 16px; bottom: 16px; z-index: 2147483647; display: block;';

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = UI_CSS;
    const template = document.createElement('template');
    template.innerHTML = UI_HTML.trim();
    shadow.append(style, template.content);

    const refs = {
      host,
      shadow,
      launcher: shadow.getElementById('cxqb-launcher'),
      launcherCount: shadow.getElementById('cxqb-launcher-count'),
      panel: shadow.getElementById('cxqb-panel'),
      collapse: shadow.getElementById('cxqb-collapse'),
      tabBar: shadow.getElementById('cxqb-tabs'),
      tabBank: shadow.getElementById('cxqb-tab-bank'),
      tabCorrection: shadow.getElementById('cxqb-tab-correction'),
      tabCorrectionBadge: shadow.getElementById('cxqb-tab-corr-badge'),
      pageBank: shadow.getElementById('cxqb-page-bank'),
      pageCorrection: shadow.getElementById('cxqb-page-correction'),
      total: shadow.getElementById('cxqb-total'),
      added: shadow.getElementById('cxqb-added'),
      statusDot: shadow.getElementById('cxqb-status-dot'),
      status: shadow.getElementById('cxqb-status'),
      correctionCard: shadow.getElementById('cxqb-corr-card'),
      correctionCount: shadow.getElementById('cxqb-corr-count'),
      correctionGraded: shadow.getElementById('cxqb-corr-graded'),
      correctionWrong: shadow.getElementById('cxqb-corr-wrong'),
      correctionWrongBtn: shadow.getElementById('cxqb-corr-wrong-btn'),
      correctionAnswerBtn: shadow.getElementById('cxqb-corr-answer-btn'),
      correctionEmpty: shadow.getElementById('cxqb-corr-empty'),
      correctionRescan: shadow.getElementById('cxqb-corr-rescan'),
      scan: shadow.getElementById('cxqb-scan'),
      exportButton: shadow.getElementById('cxqb-export'),
      fileTitle: shadow.getElementById('cxqb-folder-title'),
      fileBadge: shadow.getElementById('cxqb-file-badge'),
      currentBank: shadow.getElementById('cxqb-current-bank'),
      bankSelect: shadow.getElementById('cxqb-bank-select'),
      newBankForm: shadow.getElementById('cxqb-new-bank-form'),
      newBankName: shadow.getElementById('cxqb-new-bank-name'),
      newBankCreate: shadow.getElementById('cxqb-new-bank-create'),
      newBankCancel: shadow.getElementById('cxqb-new-bank-cancel'),
      newBank: shadow.getElementById('cxqb-new-bank'),
      folderPick: shadow.getElementById('cxqb-folder-pick'),
      endBank: shadow.getElementById('cxqb-end-bank'),
      sync: shadow.getElementById('cxqb-sync'),
      autoCapture: shadow.getElementById('cxqb-auto-capture'),
      autoWrite: shadow.getElementById('cxqb-auto-write'),
      notice: shadow.getElementById('cxqb-notice'),
      recent: shadow.getElementById('cxqb-recent'),
      clear: shadow.getElementById('cxqb-clear')
    };
    ui = refs;

    refs.launcher.addEventListener('click', () => openPanel());
    refs.collapse.addEventListener('click', () => closePanel());
    refs.tabBank.addEventListener('click', () => setActiveTab('bank'));
    refs.tabCorrection.addEventListener('click', () => setActiveTab('correction'));
    refs.tabBar.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
        return;
      }
      event.preventDefault();
      const next = activeTab === 'bank' ? 'correction' : 'bank';
      setActiveTab(next);
      (next === 'bank' ? refs.tabBank : refs.tabCorrection).focus();
    });
    refs.scan.addEventListener('click', () => scanEverywhere());
    refs.exportButton.addEventListener('click', () => exportTxt());
    refs.correctionWrongBtn.addEventListener('click', () => exportWrongQuestions());
    refs.correctionAnswerBtn.addEventListener('click', () => exportCorrectAnswers());
    refs.correctionRescan.addEventListener('click', () => scanEverywhere());
    refs.folderPick.addEventListener('click', () => selectFolder());
    refs.newBank.addEventListener('click', () => showNewBankForm(true));
    refs.newBankCancel.addEventListener('click', () => {
      hideNewBankForm();
      lastNewBankNoticeKey = '';
      session.dismissedKey = getCurrentAssessmentKey();
      writeSession();
    });
    refs.newBankCreate.addEventListener('click', async () => {
      if (refs.newBankCreate.disabled) {
        return;
      }
      refs.newBankCreate.disabled = true;
      try {
        await createNewBankFile(refs.newBankName.value);
      } finally {
        refs.newBankCreate.disabled = false;
      }
    });
    refs.newBankName.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        refs.newBankCreate.click();
      }
    });
    refs.endBank.addEventListener('click', async () => {
      refs.endBank.disabled = true;
      try {
        await endCurrentBank({ requestPermission: true });
      } finally {
        updateUI();
      }
    });
    refs.sync.addEventListener('click', async () => {
      const ok = await syncTxtFile({
        requestPermission: true,
        manual: true,
        allowEmpty: true
      });
      if (ok) {
        await refreshBankFiles();
        scheduleScan(200);
      }
      maybeCheckAssessmentSession();
    });
    refs.bankSelect.addEventListener('change', async () => {
      const fileName = refs.bankSelect.value;
      if (!fileName) {
        return;
      }
      await activateBankFile(fileName);
      refs.bankSelect.value = '';
      renderBankSelect();
    });
    refs.autoCapture.addEventListener('change', () => {
      settings = readSettings();
      settings.autoCapture = refs.autoCapture.checked;
      writeSettings(settings);
      updateUI();
      if (settings.autoCapture) {
        scheduleScan(300);
        broadcastToChildFrames();
      }
      notice(settings.autoCapture ? '已开启自动记录。' : '已暂停自动记录，仍可点击“扫描本页”。', 'info');
    });
    refs.autoWrite.addEventListener('change', () => {
      settings = readSettings();
      settings.autoWrite = refs.autoWrite.checked;
      writeSettings(settings);
      updateUI();
      if (settings.autoWrite) {
        scheduleFileSync(500);
      }
      notice(settings.autoWrite ? '已开启自动写入。' : '已关闭自动写入。', 'info');
    });
    refs.clear.addEventListener('click', () => clearBank());

    document.documentElement.appendChild(host);
    setActiveTab(activeTab);
    sessionStartCount = readBank().questions.length;
    fileHandleState = HAS_FILE_SYSTEM_ACCESS ? 'none' : 'unsupported';
    updateUI();
    restoreFolderHandle();
  }

  function setActiveTab(tabName) {
    activeTab = tabName === 'correction' ? 'correction' : 'bank';
    if (!ui) {
      return;
    }
    const isBank = activeTab === 'bank';
    ui.tabBank.classList.toggle('is-active', isBank);
    ui.tabCorrection.classList.toggle('is-active', !isBank);
    ui.tabBank.setAttribute('aria-selected', String(isBank));
    ui.tabCorrection.setAttribute('aria-selected', String(!isBank));
    ui.tabBank.tabIndex = isBank ? 0 : -1;
    ui.tabCorrection.tabIndex = isBank ? -1 : 0;
    ui.pageBank.hidden = !isBank;
    ui.pageCorrection.hidden = isBank;
  }

  function openPanel(tabName) {
    if (!ui) {
      return;
    }
    if (tabName) {
      setActiveTab(tabName);
    }
    ui.panel.hidden = false;
    ui.launcher.hidden = true;
    autoOpenedPanel = true;
    updateUI();
  }

  function closePanel() {
    if (!ui) {
      return;
    }
    ui.panel.hidden = true;
    ui.launcher.hidden = false;
    updateUI();
  }

  function notice(message, tone) {
    if (!ui) {
      return;
    }
    ui.notice.textContent = message;
    ui.notice.dataset.tone = tone || 'info';
    ui.notice.hidden = false;
    if (noticeTimer) {
      window.clearTimeout(noticeTimer);
    }
    noticeTimer = window.setTimeout(() => {
      if (ui) {
        ui.notice.hidden = true;
      }
    }, 4200);
  }

  function getStatusText(total) {
    if (!hasActiveBank()) {
      return '未开始题库。';
    }
    if (!settings.autoCapture) {
      return '自动记录已暂停，可手动点击“扫描本页”。';
    }
    if (lastScanFound > 0) {
      return `当前文档识别到 ${lastScanFound} 题，已按题干自动去重。`;
    }
    if (total > 0) {
      return `题库已收录 ${total} 题，正在监听新的题目。`;
    }
    return '等待题目出现。请进入作业或考试页面。';
  }

  function updateUI() {
    if (!ui) {
      return;
    }

    const bank = readBank();
    const total = bank.questions.length;
    if (total < sessionStartCount) {
      sessionStartCount = total;
    }
    const added = Math.max(0, total - sessionStartCount);

    ui.total.textContent = String(total);
    ui.added.textContent = String(added);
    ui.launcherCount.textContent = total > 9999 ? '9999+' : String(total);
    ui.autoCapture.checked = Boolean(settings.autoCapture);
    ui.autoWrite.checked = Boolean(settings.autoWrite);
    ui.autoWrite.disabled = !hasActiveBank();

    ui.status.textContent = getStatusText(total);
    ui.statusDot.className = 'status-dot';
    if (!settings.autoCapture) {
      ui.statusDot.classList.add('warn');
    } else if (total > 0) {
      ui.statusDot.classList.add('ok');
    } else {
      ui.statusDot.classList.add('warn');
    }

    const hasCorrection = correctionQuestions.length > 0;
    const wrongKnown = correctionQuestions.some(
      (question) => typeof question.wrong === 'boolean'
    );
    const wrongCount = correctionQuestions.filter(
      (question) => question.wrong === true
    ).length;

    ui.correctionCard.hidden = !hasCorrection;
    ui.correctionEmpty.hidden = hasCorrection;
    ui.correctionCount.textContent = `已识别 ${correctionQuestions.length} 题`;
    ui.correctionGraded.textContent = String(correctionQuestions.length);
    ui.correctionWrong.textContent = hasCorrection && wrongKnown ? String(wrongCount) : '—';
    ui.correctionWrongBtn.disabled = !hasCorrection || wrongCount === 0;
    ui.correctionAnswerBtn.disabled = !hasCorrection;

    if (hasCorrection && wrongKnown && wrongCount > 0) {
      ui.tabCorrectionBadge.hidden = false;
      ui.tabCorrectionBadge.textContent = wrongCount > 99 ? '99+' : String(wrongCount);
    } else {
      ui.tabCorrectionBadge.hidden = true;
    }
    ui.tabCorrection.title = hasCorrection
      ? `错题订正：已识别 ${correctionQuestions.length} 题${
          wrongKnown ? `，错题 ${wrongCount} 题` : ''
        }`
      : '错题订正';

    ui.fileTitle.textContent = folderHandle
      ? `题库文件夹 · ${folderHandle.name}`
      : '题库文件夹';
    ui.fileBadge.textContent = fileBadgeText();
    ui.fileBadge.className = 'file-badge';
    if (fileHandleState === 'granted' && !fileLastError) {
      ui.fileBadge.classList.add('ok');
    } else if (
      fileHandleState === 'prompt' ||
      fileHandleState === 'denied' ||
      fileHandleState === 'invalid' ||
      fileHandleState === 'otherOrigin' ||
      (fileHandleState === 'granted' && fileLastError)
    ) {
      ui.fileBadge.classList.add('warn');
    } else if (fileHandleState === 'unsupported') {
      ui.fileBadge.classList.add('error');
    }

    ui.currentBank.textContent = currentBankLabel();
    ui.currentBank.title = session.currentFile || '';
    ui.folderPick.disabled = !HAS_FILE_SYSTEM_ACCESS || bankOpInFlight;
    ui.folderPick.textContent = folderHandle ? '更换文件夹' : '选择文件夹';
    ui.newBank.disabled =
      !folderHandle || fileHandleState !== 'granted' || bankOpInFlight;
    ui.endBank.disabled = !hasActiveBank() || bankOpInFlight;
    ui.bankSelect.disabled =
      !folderHandle ||
      fileHandleState !== 'granted' ||
      bankOpInFlight ||
      folderBankFiles.filter((item) => item.name !== session.currentFile).length === 0;
    ui.sync.disabled = !hasActiveBank() || fileWriteInFlight;
    ui.sync.textContent = fileWriteInFlight ? '写入中…' : '立即同步';

    if (ui.recent) {
      ui.recent.replaceChildren();
      const recentQuestions = bank.questions.slice(-5).reverse();
      if (!recentQuestions.length) {
        const empty = document.createElement('div');
        empty.className = 'recent-empty';
        empty.textContent = '还没有收录题目。';
        ui.recent.appendChild(empty);
      } else {
        for (const question of recentQuestions) {
          const item = document.createElement('div');
          item.className = 'recent-item';
          const type = document.createElement('span');
          type.className = 'recent-type';
          type.textContent = question.type || TYPE_FALLBACK;
          const stem = document.createElement('span');
          stem.className = 'recent-stem';
          const compactStem = oneLine(question.stem);
          stem.textContent =
            compactStem.length > 90 ? compactStem.slice(0, 90) + '…' : compactStem;
          item.append(type, stem);
          ui.recent.appendChild(item);
        }
      }
    }
  }

  function maybeAutoOpenPanel() {
    if (!IS_TOP || !ui || autoOpenedPanel) {
      return;
    }
    if (
      isLikelyAssessmentPage() ||
      lastScanFound > 0 ||
      correctionQuestions.length > 0 ||
      readBank().questions.length > sessionStartCount
    ) {
      openPanel();
    }
  }

  /* ------------------------------------------------------------------ */
  /* 扫描、监听、跨 frame 同步                                          */
  /* ------------------------------------------------------------------ */

  function isLikelyAssessmentPage() {
    return /(?:^|\/)(?:work|homework|exam|test)(?:\/|$)|dowork|reVersionTestStartNew|workId=|examId=|testId=|testType=/i.test(
      location.href
    );
  }

  function pageHasAnswerDom() {
    return getAccessibleDocuments(document).some((doc) =>
      Boolean(
        doc.querySelector(
          '.mark_answer, .rightAnswerContent, .stuAnswerContent, .marking_cuo, .marking_dui'
        )
      )
    );
  }

  function scanNow(manual) {
    const autoEnabled = readSettings().autoCapture;
    if (!manual && !autoEnabled && !pageHasAnswerDom()) {
      return null;
    }
    if (scanInFlight) {
      return null;
    }
    scanInFlight = true;

    try {
      const questions = collectQuestions();
      lastScanFound = questions.length;
      const wantsBank = manual || autoEnabled;
      const shouldMergeBank = IS_TOP ? wantsBank && canRecordToBank() : wantsBank;
      if (IS_TOP) {
        try {
          updateCorrectionQuestions(questions);
        } catch (error) {
          console.warn('[学习通题库] 更新订正模式失败', error);
        }
      }
      if (questions.length) {
        const source = getCurrentSource();
        if (!IS_TOP) {
          sendQuestionsToTop(questions, source, {
            correctionOnly: !shouldMergeBank
          });
          return {
            added: 0,
            changed: 0,
            total: readBank().questions.length,
            forwarded: true
          };
        }
        if (!shouldMergeBank) {
          updateUI();
          return null;
        }
        const result = mergeQuestions(questions, source);
        if (IS_TOP) {
          sessionStartCount = sessionStartCount || 0;
          updateUI();
          if (result.added > 0 || result.changed > 0) {
            scheduleFileSync();
          }
        }
        return result;
      }
      if (!shouldMergeBank) {
        if (IS_TOP) {
          updateUI();
        }
        return null;
      }
      if (IS_TOP) {
        updateUI();
      }
      return { added: 0, changed: 0, total: readBank().questions.length };
    } catch (error) {
      console.warn('[学习通题库] 扫描题目失败', error);
      if (manual && IS_TOP) {
        notice('扫描失败：' + (error && error.message ? error.message : '未知错误'), 'error');
      }
      return null;
    } finally {
      scanInFlight = false;
      if (IS_TOP) {
        maybeAutoOpenPanel();
      }
    }
  }

  function scheduleScan(delay, manual) {
    if (!manual && !readSettings().autoCapture && !pageHasAnswerDom()) {
      return;
    }
    if (scanTimer) {
      window.clearTimeout(scanTimer);
    }
    scanTimer = window.setTimeout(() => {
      scanTimer = null;
      scanNow(Boolean(manual));
    }, typeof delay === 'number' ? delay : 700);
  }

  function scanEverywhere() {
    const hadActiveBank = hasActiveBank();
    if (IS_TOP && !hadActiveBank) {
      session.dismissedKey = '';
      lastNewBankNoticeKey = '';
      writeSession();
      maybeCheckAssessmentSession();
    }
    scanNow(true);
    broadcastToChildFrames();
    if (IS_TOP && hadActiveBank) {
      const frameCount = window.frames.length;
      const frameText = frameCount ? `，已通知 ${frameCount} 个子页面` : '';
      notice(`当前页面识别 ${lastScanFound} 题${frameText}。`, 'info');
    }
  }

  function broadcastToChildFrames() {
    try {
      for (let index = 0; index < window.frames.length; index += 1) {
        window.frames[index].postMessage({ [SCAN_MESSAGE]: true }, '*');
      }
    } catch (error) {
      // 个别 frame 无法访问时忽略
    }
  }

  function shouldWatchAddedNode(node) {
    if (!node) {
      return false;
    }
    if (node.nodeType === 3) {
      const parent = node.parentElement;
      return Boolean(parent && parent.closest(QUESTION_SELECTOR_ALL));
    }
    if (!isElement(node)) {
      return false;
    }
    if (node.id === UI_HOST_ID || node.closest(`#${UI_HOST_ID}`)) {
      return false;
    }
    try {
      return Boolean(
        node.matches(WATCH_SELECTOR) ||
          node.querySelector(WATCH_SELECTOR) ||
          node.closest(QUESTION_SELECTOR_ALL)
      );
    } catch (error) {
      return false;
    }
  }

  function startObserver() {
    if (observer) {
      return;
    }
    if (!document.body) {
      window.setTimeout(startObserver, 200);
      return;
    }
    observer = new MutationObserver((mutations) => {
      if (!readSettings().autoCapture && !pageHasAnswerDom()) {
        return;
      }
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') {
          const parent = mutation.target.parentElement;
          if (parent && parent.closest(QUESTION_SELECTOR_ALL)) {
            scheduleScan(700);
            return;
          }
          continue;
        }
        if (mutation.type === 'attributes') {
          const target = mutation.target;
          if (isElement(target)) {
            const touchesQuestion =
              target.matches(QUESTION_SELECTOR_ALL) ||
              target.closest(QUESTION_SELECTOR_ALL) ||
              target.querySelector(QUESTION_SELECTOR_ALL);
            if (touchesQuestion) {
              scheduleScan(700);
              return;
            }
          }
          continue;
        }
        for (const node of mutation.addedNodes) {
          if (shouldWatchAddedNode(node)) {
            scheduleScan(700);
            return;
          }
        }
        for (const node of mutation.removedNodes) {
          if (!isElement(node)) {
            continue;
          }
          if (
            node.matches('iframe, frame') ||
            node.matches(QUESTION_SELECTOR_ALL) ||
            node.querySelector('iframe, frame') ||
            node.querySelector(QUESTION_SELECTOR_ALL)
          ) {
            scheduleScan(900);
            return;
          }
        }
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'style', 'hidden', 'aria-hidden']
    });
  }

  function installMessageBridge() {
    window.addEventListener('message', (event) => {
      const data = event.data;
      if (!data) {
        return;
      }

      if (data[QUESTIONS_ACK] === true) {
        if (event.source !== window.top) {
          return;
        }
        const pending = pendingQuestionUploads.get(data.id);
        if (pending) {
          window.clearTimeout(pending.timer);
          pendingQuestionUploads.delete(data.id);
        }
        return;
      }

      if (data[QUESTIONS_MESSAGE] === true) {
        if (!IS_TOP || event.source === window) {
          return;
        }
        if (!isTrustedFrameOrigin(event.origin)) {
          return;
        }
        receiveUploadedQuestions(data, event.source);
        return;
      }

      if (data[FRAME_REMOVED] === true) {
        if (!IS_TOP || typeof data.frameId !== 'string') {
          return;
        }
        if (!isTrustedFrameOrigin(event.origin)) {
          return;
        }
        try {
          updateCorrectionFrame(data.frameId, [], '');
        } catch (error) {
          console.warn('[学习通题库] 清理子 frame 订正数据失败', error);
        }
        return;
      }

      if (data[SCAN_MESSAGE] === true) {
        if (!isTrustedFrameOrigin(event.origin)) {
          return;
        }
        scheduleScan(0, true);
        broadcastToChildFrames();
      }
    });

    if (!IS_TOP) {
      window.addEventListener('pagehide', (event) => {
        if (event.persisted) {
          return;
        }
        try {
          window.top.postMessage(
            { [FRAME_REMOVED]: true, frameId: FRAME_ID },
            '*'
          );
        } catch (error) {
          // 顶层页面已关闭时忽略
        }
      });
    }
  }

  function clearBank() {
    if (
      !window.confirm(
        '确定清空当前题库吗？当前题库文件也会同步为空题库。'
      )
    ) {
      return;
    }
    if (scanTimer) {
      window.clearTimeout(scanTimer);
      scanTimer = null;
    }
    if (!store.set(BANK_KEY, makeEmptyBank())) {
      notice('清空失败。', 'error');
      return;
    }
    sessionStartCount = 0;
    settings = readSettings();
    settings.autoCapture = false;
    writeSettings(settings);
    updateUI();
    if (hasActiveBank()) {
      syncTxtFile({ requestPermission: true, manual: false, allowEmpty: true });
    }
    notice('已清空当前题库。', 'info');
  }

  function registerMenus() {
    if (!IS_TOP || typeof GM_registerMenuCommand !== 'function') {
      return;
    }
    GM_registerMenuCommand('打开题库页', () => {
      if (ui) {
        openPanel('bank');
      }
    });
    GM_registerMenuCommand('打开错题订正页', () => {
      if (ui) {
        openPanel('correction');
      }
    });
    GM_registerMenuCommand('导出题库 TXT', () => exportTxt());
    GM_registerMenuCommand('导出本页错题', () => exportWrongQuestions());
    GM_registerMenuCommand('统计本页正确答案', () => exportCorrectAnswers());
    GM_registerMenuCommand('清空当前题库', () => clearBank());
  }

  function boot() {
    installMessageBridge();

    if (IS_TOP) {
      createUI();
      registerMenus();
      maybeAutoOpenPanel();
      document.addEventListener(
        'load',
        (event) => {
          if (isElement(event.target) && event.target.matches('iframe, frame')) {
            scheduleScan(900);
          }
        },
        true
      );
    }

    startObserver();
    scheduleScan(250);
    window.setTimeout(() => scheduleScan(1200), 1600);
    window.setTimeout(() => {
      maybeAutoOpenPanel();
      maybeCheckAssessmentSession();
      scheduleScan(0);
    }, 3500);

    if (IS_TOP) {
      if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(BANK_KEY, () => {
          updateUI();
          maybeAutoOpenPanel();
          scheduleFileSync();
        });
        GM_addValueChangeListener(SETTINGS_KEY, () => {
          settings = readSettings();
          updateUI();
        });
      }

      window.setInterval(() => {
        if (location.href !== lastHref) {
          lastHref = location.href;
          correctionFrames.clear();
          correctionQuestions = [];
          lastRemoteAssessmentKey = '';
          if (activeTab === 'correction') {
            setActiveTab('bank');
          }
          updateUI();
          maybeAutoOpenPanel();
          maybeCheckAssessmentSession();
          scheduleScan(300);
        }
        const bank = readBank();
        updateUI();
        maybeAutoOpenPanel();
        maybeCheckAssessmentSession();
        if (
          hasActiveBank() &&
          folderHandle &&
          fileHandleState === 'granted' &&
          settings.autoWrite
        ) {
          // 兜底：某些脚本管理器不会触发跨 frame 的存储变化事件
          const stamp = bankStamp(bank);
          if (stamp !== lastBankStamp) {
            scheduleFileSync();
          }
        } else {
          lastBankStamp = bankStamp(bank);
        }
      }, 3000);
    }
  }

  let lastBankStamp = '';

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot, { once: true });
  } else {
    boot();
  }
})();
