/* ============================================================
   个人阅读角落 — 逻辑 v1.2.0
   纯前端，无后端依赖。

   存储结构（v1.2 起主用 IndexedDB，库名 bookshelf-db，三个对象仓）：
   - books     书籍数据（记录内 cover 恒为 null，封面图片见 covers 仓）
   - covers    封面图片 Blob，按书籍 id 关联 { id, blob }
   - settings  设置类数据 { key, value }：schemaVersion / series / views /
               tagColors / goal / meta / wallpaper（data 为 Blob）/ theme

   数据版本：settings 仓 schemaVersion 记录（当前 3）。
   首次启动检测到旧版 localStorage（v1.1 及更早）数据时自动迁移：
   单事务整体写入，事务内落版本标记，成功与否原子生效；失败不写标记、
   不动旧数据，下次启动自动重试。旧 localStorage 数据迁移后保留不删，
   作为迁移前的安全副本。

   兼容回退：浏览器不支持 IndexedDB 或打开失败时（如部分浏览器的
   file:// 场景），自动退回 v1.1 的 localStorage 存储方式（封面内嵌
   dataURL 字符串，键名与 v1.1 完全一致），行为与数据格式不变。

   书籍字段（schemaVersion 3；导出 JSON 中 cover 为 dataURL，与 v1.1 一致）：
   { id, title, author, publisher, purchaseDate, type, status, rating,
     notes, cover, tags[], progress{type,value,total,unit},
     history[{time, progress}], startDate, finishDate,
     seriesId, order, createdAt }

   [扩展预留] 书籍卡片当前为“全量渲染 + 封面懒加载”，数据量大后可在
   render() 处替换为窗口化渲染；封面 objectURL 按书籍 id 缓存，
   render() 时清理失效项。
   ============================================================ */
(function () {
  'use strict';

  // ---------- 常量 ----------
  const APP_VERSION = '1.3.0';
  const SCHEMA_VERSION = 3;
  const LIBRARY_KEY = 'bookshelf:books';
  const BACKUP_KEY = 'bookshelf_backup';
  const META_KEY = 'bookshelf:meta';
  const VIEWS_KEY = 'bookshelf:views';
  const SERIES_KEY = 'bookshelf:series';
  const GOAL_KEY = 'bookshelf:goal';
  const TAGCOLORS_KEY = 'bookshelf:tagColors';
  const THEME_KEY = 'bookshelf:theme';
  const WALLPAPER_KEY = 'bookshelf:wallpaper';

  // IndexedDB（主存储）：库名 / 版本 / 对象仓见文件头说明
  const IDB_NAME = 'bookshelf-db';
  const IDB_VERSION = 1;

  const COVER_MAX_DIM = 500;      // 封面最长边（px），强制压缩控制存储
  const COVER_QUALITY = 0.75;     // 封面 JPEG 质量
  const WALLPAPER_MAX_DIM = 1920; // 壁纸最长边
  const WALLPAPER_QUALITY = 0.82; // 壁纸压缩质量

  const MAX_TAGS_PER_BOOK = 8;
  const MAX_TAG_LEN = 12;
  const TAG_PALETTE = ['gold', 'wine', 'violet', 'green', 'blue', 'rose', 'slate'];

  const TYPE_LABELS = { physical: '实体书', ebook: '电子书' };
  const STATUS_LABELS = { unread: '未读', reading: '在读', read: '已读' };
  const PROGRESS_TYPES = ['percent', 'page', 'custom'];
  const FILTER_KEYS = ['all', 'physical', 'ebook', 'unread', 'reading', 'read'];
  const SORT_KEYS = ['default', 'purchase-desc', 'purchase-asc', 'finish-desc', 'finish-asc', 'rating-desc', 'rating-asc'];
  const MODAL_CLOSE_MS = 170;

  // ============================================================
  // 书脊书架的默认可替换配置（第一版）
  // 封面色、示例文字集中在这里；字体与卷轴/木架配色在 style.css
  // 的「书脊书架」变量里。以后换封面、换文案、换配色，优先改这两处。
  // ============================================================
  const SHELF_LOOK = {
    // 纯色占位封面。spine 书脊，face 正面底色，ink 正面书名。
    covers: [
      { spine: '#7c2f32', face: '#f4e7d4', ink: '#3a221c' },
      { spine: '#1e4d62', face: '#e7eef1', ink: '#122430' },
      { spine: '#3d5c3a', face: '#e7f0e4', ink: '#1a2b18' },
      { spine: '#6b4a22', face: '#f3ead6', ink: '#2c1e10' },
      { spine: '#3e3560', face: '#ece8f4', ink: '#221c36' },
      { spine: '#5c3a3a', face: '#f6ece6', ink: '#2a1818' }
    ],
    // 只在书架为空时自动放入，或由「加载示例」补上缺失的几本。
    // 字段全部落在现有书籍结构里，不新增、不覆盖用户已有的书。
    samples: [
      {
        id: 'sample-hongloumeng',
        title: '红楼梦',
        author: '曹雪芹',
        publisher: '人民文学出版社',
        purchaseDate: '2024-03-12',
        status: 'reading',
        rating: 5,
        notes: '大观园里四家的兴衰。',
        tags: ['古典小说', '四大名著'],
        progress: { type: 'percent', value: 36, total: null, unit: '页' },
        startDate: '2026-01-08'
      },
      {
        id: 'sample-sanguoyanyi',
        title: '三国演义',
        author: '罗贯中',
        publisher: '人民文学出版社',
        purchaseDate: '2023-11-02',
        status: 'unread',
        rating: 0,
        notes: '汉末群雄，直到三分归晋。',
        tags: ['古典小说', '四大名著'],
        progress: null
      },
      {
        id: 'sample-shuihuzhuan',
        title: '水浒传',
        author: '施耐庵',
        publisher: '人民文学出版社',
        purchaseDate: '2022-06-18',
        status: 'read',
        rating: 4,
        notes: '梁山聚义，而后风流云散。',
        tags: ['古典小说', '四大名著'],
        progress: { type: 'percent', value: 100, total: null, unit: '页' },
        startDate: '2025-04-01',
        finishDate: '2025-09-20'
      },
      {
        id: 'sample-xiyouji',
        title: '西游记',
        author: '吴承恩',
        publisher: '人民文学出版社',
        purchaseDate: '2021-08-09',
        status: 'reading',
        rating: 0,
        notes: '师徒西行取经的神魔故事。',
        tags: ['古典小说', '四大名著'],
        progress: { type: 'page', value: 40, total: 100, unit: '页' },
        startDate: '2026-11-02'
      }
    ]
  };

  // 复姓先查表，多音字姓按常见姓氏读音。其余汉字交给浏览器的拼音排序。
  const COMPOUND_SURNAMES = {
    '欧阳': 'O', '太史': 'T', '端木': 'D', '上官': 'S', '司马': 'S', '东方': 'D',
    '独孤': 'D', '南宫': 'N', '万俟': 'M', '闻人': 'W', '夏侯': 'X', '诸葛': 'Z',
    '尉迟': 'Y', '公羊': 'G', '皇甫': 'H', '宗政': 'Z', '濮阳': 'P', '公冶': 'G',
    '申屠': 'S', '公孙': 'G', '慕容': 'M', '仲孙': 'Z', '钟离': 'Z', '长孙': 'Z',
    '宇文': 'Y', '司徒': 'S', '鲜于': 'X', '司空': 'S', '闾丘': 'L', '子车': 'Z',
    '亓官': 'Q', '司寇': 'S', '巫马': 'W', '公西': 'G', '颛孙': 'Z', '壤驷': 'R',
    '公良': 'G', '漆雕': 'Q', '乐正': 'Y', '宰父': 'Z', '谷梁': 'G', '拓跋': 'T',
    '夹谷': 'J', '轩辕': 'X', '令狐': 'L', '段干': 'D', '百里': 'B', '呼延': 'H',
    '东郭': 'D', '南门': 'N', '羊舌': 'Y', '微生': 'W', '左丘': 'Z', '西门': 'X',
    '第五': 'D', '南荣': 'N', '东里': 'D', '东宫': 'D', '仲长': 'Z', '子书': 'Z',
    '即墨': 'J', '达奚': 'D', '褚师': 'C'
  };
  const SURNAME_INITIAL = {
    '曾': 'Z', '单': 'S', '仇': 'Q', '解': 'X', '乐': 'Y', '区': 'O',
    '查': 'Z', '翟': 'Z', '覃': 'Q', '繁': 'P', '折': 'S', '朴': 'P', '盖': 'G'
  };
  // 拼音分区锚点，必须按 A–Z 排列（中文无 I / U / V 声母）
  const PINYIN_ANCHORS = [
    ['A', '阿'], ['B', '八'], ['C', '嚓'], ['D', '咑'], ['E', '妸'], ['F', '发'],
    ['G', '旮'], ['H', '哈'], ['J', '讥'], ['K', '咔'], ['L', '垃'], ['M', '妈'],
    ['N', '拿'], ['O', '噢'], ['P', '啪'], ['Q', '七'], ['R', '呥'], ['S', '仨'],
    ['T', '他'], ['W', '哇'], ['X', '夕'], ['Y', '丫'], ['Z', '匝']
  ];
  const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');

  // ---------- DOM ----------
  const els = {
    searchInput: document.getElementById('searchInput'),
    themeToggle: document.getElementById('themeToggle'),
    addBookBtn: document.getElementById('addBookBtn'),
    exportBtn: document.getElementById('exportBtn'),
    importBtn: document.getElementById('importBtn'),
    importInput: document.getElementById('importInput'),
    settingsBtn: document.getElementById('settingsBtn'),
    settingsModal: document.getElementById('settingsModal'),
    settingsCloseBtn: document.getElementById('settingsCloseBtn'),
    wallpaperLayer: document.getElementById('wallpaperLayer'),
    wallpaperImg: document.getElementById('wallpaperImg'),
    wallpaperThumb: document.getElementById('wallpaperThumb'),
    wallpaperInput: document.getElementById('wallpaperInput'),
    uploadWallpaperBtn: document.getElementById('uploadWallpaperBtn'),
    resetWallpaperBtn: document.getElementById('resetWallpaperBtn'),
    blurRange: document.getElementById('blurRange'),
    blurValue: document.getElementById('blurValue'),
    dimRange: document.getElementById('dimRange'),
    dimValue: document.getElementById('dimValue'),
    storageEstimate: document.getElementById('storageEstimate'),
    lastExportInfo: document.getElementById('lastExportInfo'),
    copyDataBtn: document.getElementById('copyDataBtn'),
    filterPills: document.getElementById('filterPills'),
    tagFilters: document.getElementById('tagFilters'),
    ratingSelect: document.getElementById('ratingSelect'),
    sortSelect: document.getElementById('sortSelect'),
    viewSelect: document.getElementById('viewSelect'),
    viewSaveBtn: document.getElementById('viewSaveBtn'),
    viewDeleteBtn: document.getElementById('viewDeleteBtn'),
    seriesSelect: document.getElementById('seriesSelect'),
    seriesInfoBtn: document.getElementById('seriesInfoBtn'),
    statsBtn: document.getElementById('statsBtn'),
    statsModal: document.getElementById('statsModal'),
    statsCloseBtn: document.getElementById('statsCloseBtn'),
    goalYearLabel: document.getElementById('goalYearLabel'),
    goalText: document.getElementById('goalText'),
    goalBar: document.getElementById('goalBar'),
    goalInput: document.getElementById('goalInput'),
    goalSaveBtn: document.getElementById('goalSaveBtn'),
    statFinishedYear: document.getElementById('statFinishedYear'),
    statFinishedMonth: document.getElementById('statFinishedMonth'),
    statReading: document.getElementById('statReading'),
    statUnread: document.getElementById('statUnread'),
    statAvg: document.getElementById('statAvg'),
    statPagesMonth: document.getElementById('statPagesMonth'),
    statPagesYear: document.getElementById('statPagesYear'),
    statsTags: document.getElementById('statsTags'),
    batchToggleBtn: document.getElementById('batchToggleBtn'),
    batchBar: document.getElementById('batchBar'),
    batchCount: document.getElementById('batchCount'),
    batchTagAddBtn: document.getElementById('batchTagAddBtn'),
    batchTagRemoveBtn: document.getElementById('batchTagRemoveBtn'),
    batchDeleteBtn: document.getElementById('batchDeleteBtn'),
    batchExitBtn: document.getElementById('batchExitBtn'),
    seriesModal: document.getElementById('seriesModal'),
    seriesModalTitle: document.getElementById('seriesModalTitle'),
    seriesModalCloseBtn: document.getElementById('seriesModalCloseBtn'),
    seriesNameInput: document.getElementById('seriesNameInput'),
    seriesDescInput: document.getElementById('seriesDescInput'),
    seriesSortSelect: document.getElementById('seriesSortSelect'),
    seriesTotalProgress: document.getElementById('seriesTotalProgress'),
    seriesCounts: document.getElementById('seriesCounts'),
    seriesBookList: document.getElementById('seriesBookList'),
    seriesSaveBtn: document.getElementById('seriesSaveBtn'),
    seriesDeleteBtn: document.getElementById('seriesDeleteBtn'),
    resultCount: document.getElementById('resultCount'),
    letterBar: document.getElementById('letterBar'),
    layoutShelfBtn: document.getElementById('layoutShelfBtn'),
    layoutGalleryBtn: document.getElementById('layoutGalleryBtn'),
    loadSamplesBtn: document.getElementById('loadSamplesBtn'),
    shelfStage: document.getElementById('shelfStage'),
    grid: document.getElementById('grid'),
    emptyState: document.getElementById('emptyState'),

    bookModal: document.getElementById('bookModal'),
    modalTitle: document.getElementById('modalTitle'),
    modalCloseBtn: document.getElementById('modalCloseBtn'),
    bookForm: document.getElementById('bookForm'),
    coverPreview: document.getElementById('coverPreview'),
    coverInput: document.getElementById('coverInput'),
    uploadCoverBtn: document.getElementById('uploadCoverBtn'),
    removeCoverBtn: document.getElementById('removeCoverBtn'),
    titleInput: document.getElementById('titleInput'),
    authorInput: document.getElementById('authorInput'),
    publisherInput: document.getElementById('publisherInput'),
    purchaseDateInput: document.getElementById('purchaseDateInput'),
    typeInput: document.getElementById('typeInput'),
    statusInput: document.getElementById('statusInput'),
    starRating: document.getElementById('starRating'),
    progressTypeInput: document.getElementById('progressTypeInput'),
    progressValueInput: document.getElementById('progressValueInput'),
    progressTotalInput: document.getElementById('progressTotalInput'),
    progressUnitRow: document.getElementById('progressUnitRow'),
    progressUnitInput: document.getElementById('progressUnitInput'),
    seriesSelectInput: document.getElementById('seriesSelectInput'),
    newSeriesInput: document.getElementById('newSeriesInput'),
    tagChips: document.getElementById('tagChips'),
    tagInput: document.getElementById('tagInput'),
    tagSuggest: document.getElementById('tagSuggest'),
    notesInput: document.getElementById('notesInput'),
    cancelBtn: document.getElementById('cancelBtn'),

    detailModal: document.getElementById('detailModal'),
    detailTitle: document.getElementById('detailTitle'),
    detailPrevBtn: document.getElementById('detailPrevBtn'),
    detailNextBtn: document.getElementById('detailNextBtn'),
    detailCloseBtn: document.getElementById('detailCloseBtn'),
    detailBody: document.getElementById('detailBody'),
    detailCover: document.getElementById('detailCover'),
    detailExtra: document.getElementById('detailExtra'),
    detailStatusSelect: document.getElementById('detailStatusSelect'),
    detailProgressType: document.getElementById('detailProgressType'),
    detailProgressValue: document.getElementById('detailProgressValue'),
    detailProgressTotal: document.getElementById('detailProgressTotal'),
    detailProgressUnit: document.getElementById('detailProgressUnit'),
    detailProgressPct: document.getElementById('detailProgressPct'),
    historyList: document.getElementById('historyList'),
    historyBlock: document.getElementById('historyBlock'),
    mdEditTab: document.getElementById('mdEditTab'),
    mdPreviewTab: document.getElementById('mdPreviewTab'),
    mdPreview: document.getElementById('mdPreview'),
    detailNotesInput: document.getElementById('detailNotesInput'),
    detailEditBtn: document.getElementById('detailEditBtn'),
    detailSaveNotesBtn: document.getElementById('detailSaveNotesBtn'),

    confirmModal: document.getElementById('confirmModal'),
    confirmTitle: document.getElementById('confirmTitle'),
    confirmText: document.getElementById('confirmText'),
    confirmInput: document.getElementById('confirmInput'),
    confirmButtons: document.getElementById('confirmButtons'),

    toast: document.getElementById('toast')
  };

  // ---------- 状态 ----------
  // 数据在 boot() → initStorage() 完成后加载；此处先声明空值。
  // storageReady 之前所有持久化写入静默跳过，避免加载完成前被默认值覆盖。
  let books = [];
  let series = [];
  let views = [];
  let tagColors = {};
  let meta = {};
  let goal = { year: new Date().getFullYear(), target: 0 };

  let currentFilter = 'all';
  let activeTag = null;        // 当前选中的标签筛选；null 表示不限
  let activeSeriesId = null;   // 当前筛选的系列；null 表示不限
  let currentRating = '';      // 评分筛选：'' 不限 / 'none' 未评分 / '1'-'5' 最低评分
  let currentSort = 'default'; // 排序方式
  let activeViewName = null;   // 当前应用的自定义视图名
  let searchQuery = '';
  let searchTokens = [];       // 搜索分词（空格分隔，全部匹配）
  let activeInitial = null;    // 作者拼音首字母；null 表示不限
  let layoutMode = 'shelf';    // 'shelf' 书脊书架 | 'gallery' 画廊
  let shelfFocusId = null;     // 书架上转到正面的那一本
  let shelfAnimToken = 0;

  let editingBookId = null;    // 正在编辑的书 id；null 表示新增
  let modalCover = null;       // 弹窗中当前的封面 dataURL
  let modalRating = 0;         // 弹窗中当前的评分（0 = 未评分）
  let modalTags = [];          // 弹窗中当前的标签列表

  let detailBookId = null;     // 详情弹窗当前展示的书 id
  let detailFlight = null;     // 从书架封面展开详情的进行中的动画
  let detailListIds = [];      // 打开详情时的列表快照（上一本/下一本导航用）
  let confirmCallback = null;  // 通用确认弹窗的回调

  let batchMode = false;       // 批量多选模式
  let selectedIds = new Set(); // 批量模式选中的书 id

  let wallpaper = { data: null, blur: 0, dim: 0 }; // 外观设置：IndexedDB 模式下 data 为 Blob，回退模式为 dataURL
  let wallpaperSaveTimer = null;
  let themePref = 'dark';       // 当前主题，initStorage() 加载
  let storageReady = false;     // initStorage() 完成后才允许持久化写入

  // ============================================================
  // 数据层（读 / 写 / 校验集中在此，界面层不直接碰 localStorage）
  // ============================================================

  function loadJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function saveJSON(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      return true;
    } catch (e) {
      return false;
    }
  }

  // ============================================================
  // 存储后端：主用 IndexedDB（books / covers / settings 三仓），
  // 不可用时回退 v1.1 的 localStorage。
  // 应用始终以内存中的 books / series / ... 为准，保存时整体落库：
  // 书籍 + 封面在单个事务内 clear + putAll，天然清理孤儿封面；
  // Blob 结构克隆按引用传递，重复写入开销很小。
  // ============================================================

  let storageMode = 'ls';       // 'idb' | 'ls'，initStorage() 内确定
  let db = null;
  let idbOpenFailed = false;    // 打开失败（区别于环境不支持），用于回退提示

  const LS_KEY_OF_SETTING = {
    series: SERIES_KEY, views: VIEWS_KEY, tagColors: TAGCOLORS_KEY,
    goal: GOAL_KEY, meta: META_KEY, wallpaper: WALLPAPER_KEY, theme: THEME_KEY
  };

  function idbReq(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB 请求失败'));
    });
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB 事务失败'));
      tx.onabort = () => reject(tx.error || new Error('IndexedDB 事务中止'));
    });
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      let req;
      try {
        req = indexedDB.open(IDB_NAME, IDB_VERSION);
      } catch (e) { reject(e); return; }
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('books')) d.createObjectStore('books', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('covers')) d.createObjectStore('covers', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('settings')) d.createObjectStore('settings', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB 打开失败'));
      req.onblocked = () => reject(new Error('IndexedDB 被其他标签页占用'));
    });
  }

  async function idbReadAll() {
    const tx = db.transaction(['books', 'covers', 'settings'], 'readonly');
    const r = await Promise.all([
      idbReq(tx.objectStore('books').getAll()),
      idbReq(tx.objectStore('covers').getAll()),
      idbReq(tx.objectStore('settings').getAll())
    ]);
    const settings = {};
    r[2].forEach(rec => { if (rec && rec.key) settings[rec.key] = rec.value; });
    return { bookRecs: r[0], coverRecs: r[1], settings: settings };
  }

  // 书籍落库副本：cover 字段恒为 null，图片本体在 covers 仓
  function bookStoreRecord(b) {
    const rec = Object.assign({}, b);
    rec.cover = null;
    return rec;
  }

  function idbPersistBooks() {
    return new Promise(resolve => {
      try {
        const tx = db.transaction(['books', 'covers'], 'readwrite');
        const bs = tx.objectStore('books');
        const cs = tx.objectStore('covers');
        bs.clear();
        cs.clear();
        books.forEach(b => {
          bs.put(bookStoreRecord(b));
          if (b.cover instanceof Blob) cs.put({ id: b.id, blob: b.cover });
        });
        txDone(tx).then(() => resolve(true), () => resolve(false));
      } catch (e) { resolve(false); }
    });
  }

  function idbSaveSetting(key, value) {
    return new Promise(resolve => {
      try {
        const tx = db.transaction('settings', 'readwrite');
        tx.objectStore('settings').put({ key: key, value: value });
        txDone(tx).then(() => resolve(true), () => resolve(false));
      } catch (e) { resolve(false); }
    });
  }

  // 设置类数据统一写入口（series / views / tagColors / goal / meta / wallpaper）
  function saveSetting(key, value) {
    if (!storageReady) return;
    if (storageMode === 'idb') {
      idbSaveSetting(key, value).then(ok => {
        if (!ok) showToast('保存失败：数据写入出错');
      });
    } else {
      try {
        localStorage.setItem(LS_KEY_OF_SETTING[key], JSON.stringify(value));
      } catch (e) {
        showToast('保存失败：浏览器存储空间不足');
      }
    }
  }

  // 书籍 + 系列一起落库并等待结果（导入回滚需要确定的成败）
  async function persistAllWithSeries() {
    if (storageMode === 'idb') {
      const okBooks = await idbPersistBooks();
      const okSeries = await idbSaveSetting('series', series);
      return okBooks && okSeries;
    }
    try {
      writeLibrary(books);
    } catch (e) {
      return false;
    }
    return saveJSON(SERIES_KEY, series);
  }

  // v1.1（localStorage）→ v1.2（IndexedDB）一次性迁移：
  // 读旧键 → 规范化（封面 dataURL 转 Blob）→ 单事务写入（含版本标记）。
  // 任何一步失败都不写标记、不改旧数据，下次启动自动重试；
  // 旧 localStorage 数据迁移成功后也原样保留，作为安全副本。
  async function migrateLocalStorageIntoIdb() {
    try {
      const lib = readLibraryRaw();
      const migBooks = lib.books.map(normalizeBook).filter(Boolean);
      const migSeries = normalizeSeriesList(loadJSON(SERIES_KEY, []));
      const migViews = normalizeViewList(loadJSON(VIEWS_KEY, []));
      const migTagColors = normalizeTagColors(loadJSON(TAGCOLORS_KEY, {}));
      let migMeta = loadJSON(META_KEY, {});
      if (!migMeta || typeof migMeta !== 'object' || Array.isArray(migMeta)) migMeta = {};
      const migGoal = normalizeGoal(loadJSON(GOAL_KEY, null));
      const migWallpaper = normalizeWallpaper(loadJSON(WALLPAPER_KEY, null), true);
      if (migWallpaper.data) {
        const blob = dataURLToBlob(migWallpaper.data);
        migWallpaper.data = blob || null; // 转换失败仅放弃壁纸，不阻断迁移
      }
      let migTheme = null;
      try { migTheme = localStorage.getItem(THEME_KEY); } catch (e) { /* 忽略 */ }
      if (migTheme !== 'light' && migTheme !== 'dark') migTheme = 'dark';
      const metaOut = Object.assign({}, migMeta, { migratedToIdb: Date.now() });

      const tx = db.transaction(['books', 'covers', 'settings'], 'readwrite');
      const bs = tx.objectStore('books');
      const cs = tx.objectStore('covers');
      const ss = tx.objectStore('settings');
      bs.clear();
      cs.clear();
      migBooks.forEach(b => {
        bs.put(bookStoreRecord(b));
        if (b.cover instanceof Blob) cs.put({ id: b.id, blob: b.cover });
      });
      ss.put({ key: 'series', value: migSeries });
      ss.put({ key: 'views', value: migViews });
      ss.put({ key: 'tagColors', value: migTagColors });
      ss.put({ key: 'goal', value: migGoal });
      ss.put({ key: 'wallpaper', value: migWallpaper });
      ss.put({ key: 'theme', value: migTheme });
      ss.put({ key: 'meta', value: metaOut });
      ss.put({ key: 'schemaVersion', value: SCHEMA_VERSION });
      await txDone(tx);
      // 在旧存储的 meta 里留标记：日后若 IndexedDB 打开失败回退，可提示数据可能过期
      try { localStorage.setItem(META_KEY, JSON.stringify(metaOut)); } catch (e) { /* 仅影响回退提示 */ }
      return true;
    } catch (e) {
      return false;
    }
  }

  // 启动加载：确定后端 → 首次运行时迁移 → 全量读入内存
  async function initStorage() {
    let useIdb = false;
    try { useIdb = typeof indexedDB !== 'undefined' && indexedDB !== null; } catch (e) { useIdb = false; }
    if (useIdb) {
      try {
        db = await openDb();
        storageMode = 'idb';
      } catch (e) {
        db = null;
        idbOpenFailed = true;
        storageMode = 'ls';
      }
    }

    if (storageMode === 'idb') {
      try {
        let all = await idbReadAll();
        if (all.settings.schemaVersion == null) {
          const ok = await migrateLocalStorageIntoIdb();
          if (!ok) {
            storageMode = 'ls'; // 迁移失败：回退旧存储，下次启动重试
          } else {
            all = await idbReadAll(); // 回读校验迁移结果
          }
        }
        if (storageMode === 'idb') {
          const coverMap = new Map();
          all.coverRecs.forEach(r => {
            if (r && r.id && r.blob instanceof Blob) coverMap.set(r.id, r.blob);
          });
          books = all.bookRecs.map(normalizeBook).filter(Boolean);
          books.forEach(b => {
            if (!b.cover) {
              const blob = coverMap.get(b.id);
              if (blob) b.cover = blob;
            }
          });
          series = normalizeSeriesList(all.settings.series || []);
          views = normalizeViewList(all.settings.views || []);
          tagColors = normalizeTagColors(all.settings.tagColors);
          meta = (all.settings.meta && typeof all.settings.meta === 'object' && !Array.isArray(all.settings.meta))
            ? all.settings.meta : {};
          goal = normalizeGoal(all.settings.goal);
          wallpaper = normalizeWallpaper(all.settings.wallpaper, false);
          themePref = (all.settings.theme === 'light' || all.settings.theme === 'dark') ? all.settings.theme : 'dark';
          return;
        }
      } catch (e) {
        db = null;
        idbOpenFailed = true;
        storageMode = 'ls';
      }
    }

    // localStorage 模式（回退或旧环境）：v1.1 原有读取路径
    books = loadBooks();
    series = normalizeSeriesList(loadJSON(SERIES_KEY, []));
    views = loadViews();
    tagColors = loadTagColors();
    meta = loadJSON(META_KEY, {}) || {};
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) meta = {};
    goal = loadGoal();
    wallpaper = normalizeWallpaper(loadJSON(WALLPAPER_KEY, null), true);
    let storedTheme = null;
    try { storedTheme = localStorage.getItem(THEME_KEY); } catch (e) { /* 忽略 */ }
    themePref = (storedTheme === 'light' || storedTheme === 'dark') ? storedTheme : 'dark';
    if (idbOpenFailed && meta.migratedToIdb) {
      // 曾成功迁移过，如今 IndexedDB 打不开：当前显示的是迁移前旧数据，需提醒
      setTimeout(() => showToast('IndexedDB 不可用，已切换为兼容模式，显示的可能是迁移前的旧数据'), 400);
    }
  }

  // 读取书库，兼容 v1 裸数组 / v1 对象 / v2 结构
  function readLibraryRaw() {
    try {
      const raw = localStorage.getItem(LIBRARY_KEY);
      if (!raw) return { books: [], legacy: false, version: SCHEMA_VERSION };
      const data = JSON.parse(raw);
      if (Array.isArray(data)) return { books: data, legacy: true, version: 0 }; // v1.0 之前：无 schemaVersion
      if (data && Array.isArray(data.books)) {
        return { books: data.books, legacy: false, version: Number(data.schemaVersion) || 1 };
      }
      return { books: [], legacy: false, version: SCHEMA_VERSION };
    } catch (e) {
      return { books: [], legacy: false, version: SCHEMA_VERSION };
    }
  }

  function writeLibrary(booksArr) {
    localStorage.setItem(LIBRARY_KEY, JSON.stringify({
      schemaVersion: SCHEMA_VERSION,
      books: booksArr
    }));
  }

  function loadBooks() {
    const lib = readLibraryRaw();
    const normalized = lib.books.map(normalizeBook).filter(Boolean);
    if (lib.legacy || lib.version !== SCHEMA_VERSION) {
      // 旧版/旧版本数据平滑迁移：加载时立即升级到当前结构（纯增量，不丢字段）
      try { writeLibrary(normalized); } catch (e) { /* 失败则延后到首次保存 */ }
    }
    return normalized;
  }

  function saveBooks() {
    if (!storageReady) return;
    if (storageMode === 'idb') {
      idbPersistBooks().then(ok => {
        if (!ok) showToast('保存失败：数据写入出错');
      });
    } else {
      try {
        writeLibrary(books);
      } catch (e) {
        showToast('保存失败：浏览器存储空间不足');
      }
    }
  }

  // ---------- 工具 ----------
  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  function clampInt(v, min, max) {
    const n = Math.floor(Number(v));
    if (!Number.isFinite(n)) return null;
    return Math.min(max, Math.max(min, n));
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  function todayStr() {
    const d = new Date();
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  function timeToDateStr(t) {
    const d = new Date(Number(t));
    if (isNaN(d.getTime())) return null;
    return d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0');
  }

  function normalizeDate(v) {
    return (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) ? v : null;
  }

  // 按书名取一色。书架书脊、正面占位、画廊无封面卡片共用这一套。
  function coverTone(title) {
    const t = title || '';
    let sum = 0;
    for (let i = 0; i < t.length; i++) sum += t.charCodeAt(i);
    return SHELF_LOOK.covers[sum % SHELF_LOOK.covers.length];
  }

  let pinyinCollator = null;
  function getPinyinCollator() {
    if (!pinyinCollator) {
      try { pinyinCollator = new Intl.Collator('zh-CN-u-co-pinyin'); }
      catch (e) { pinyinCollator = new Intl.Collator('zh'); }
    }
    return pinyinCollator;
  }

  // 作者名 → A–Z。曹雪芹是 C，吴承恩是 W。空作者或非字母开头归到「#」，只在「全部」里出现。
  function authorInitial(author) {
    let s = String(author || '').trim();
    s = s.replace(/^[（(【\[〔].*?[）)】\]〕]\s*/, '');
    if (!s) return '#';
    const first = s.split(/[\/／|｜,，、&＆;；]+/)[0].trim();
    if (!first) return '#';
    const compound = COMPOUND_SURNAMES[first.slice(0, 2)];
    if (compound) return compound;
    const ch = first.charAt(0);
    if (/[A-Za-z]/.test(ch)) return ch.toUpperCase();
    if (SURNAME_INITIAL[ch]) return SURNAME_INITIAL[ch];
    if (!/[\u3400-\u9fff]/.test(ch)) return '#';
    const collator = getPinyinCollator();
    let letter = '#';
    for (let i = 0; i < PINYIN_ANCHORS.length; i++) {
      if (collator.compare(ch, PINYIN_ANCHORS[i][1]) >= 0) letter = PINYIN_ANCHORS[i][0];
    }
    return letter;
  }

  function formatAddedDate(book) {
    return timeToDateStr(book && book.createdAt) || '未知';
  }

  function progressLabel(book) {
    const p = book && book.progress;
    if (!p) return '未记录';
    if (p.type === 'percent') return (p.value || 0) + '%';
    if (p.type === 'page') {
      return (p.value || 0) + (p.total ? ' / ' + p.total : '') + ' 页';
    }
    return (p.value || 0) + (p.total ? ' / ' + p.total : '') + (p.unit || '');
  }

  // 将图片文件压缩为 dataURL，控制 localStorage 占用
  function compressImage(file, maxDim, quality) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = reject;
      reader.onload = () => {
        const img = new Image();
        img.onerror = reject;
        img.onload = () => {
          const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
          const w = Math.max(1, Math.round(img.width * scale));
          const h = Math.max(1, Math.round(img.height * scale));
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff'; // PNG 透明区域转 JPEG 时垫白底
          ctx.fillRect(0, 0, w, h);
          ctx.drawImage(img, 0, 0, w, h);
          if (storageMode === 'idb') {
            // IndexedDB 模式：直接产出 Blob，避免 base64 膨胀
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('图片编码失败'))), 'image/jpeg', quality);
          } else {
            resolve(canvas.toDataURL('image/jpeg', quality));
          }
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // dataURL（base64）→ Blob；非 base64 或解析失败返回 null
  function dataURLToBlob(dataURL) {
    const m = /^data:([^;,]+);base64,(.*)$/.exec(String(dataURL));
    if (!m) return null;
    try {
      const bin = atob(m[2]);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return new Blob([arr], { type: m[1] });
    } catch (e) {
      return null;
    }
  }

  function blobToDataURL(blob) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error || new Error('读取失败'));
      r.readAsDataURL(blob);
    });
  }

  // ---------- 书籍规范化（旧数据 / 表单 / 导入共用） ----------
  function normalizeProgress(raw, legacyRead, legacyTotal) {
    if (raw && typeof raw === 'object') {
      const type = PROGRESS_TYPES.indexOf(raw.type) >= 0 ? raw.type : 'percent';
      let value = clampInt(raw.value, 0, type === 'percent' ? 100 : 1000000);
      let total = type === 'percent'
        ? null
        : (raw.total == null ? null : clampInt(raw.total, 1, 1000000));
      if (value == null) value = 0;
      if (total != null && value > total) value = total;
      const unit = String(raw.unit || '').trim().slice(0, 6) || '页';
      return { type: type, value: value, total: total, unit: unit };
    }
    // 旧版字段迁移：pagesRead / pagesTotal → page 型进度
    if (legacyRead != null || legacyTotal != null) {
      return { type: 'page', value: legacyRead || 0, total: legacyTotal, unit: '页' };
    }
    return null;
  }

  function normalizeHistoryNode(n) {
    if (!n || typeof n !== 'object') return null;
    const time = Number(n.time);
    if (!Number.isFinite(time) || time <= 0) return null;
    const progress = normalizeProgress(n.progress, null, null);
    if (!progress) return null;
    return { time: Math.round(time), progress: progress };
  }

  // 封面统一形态：IndexedDB 模式为 Blob（存 covers 仓），回退模式为 dataURL 字符串
  function normalizeCover(c) {
    if (c instanceof Blob) {
      if (storageMode !== 'idb') return null; // 回退模式不支持 Blob，正常流程不会出现
      return (c.type && c.type.indexOf('image/') === 0) ? c : null;
    }
    if (typeof c === 'string' && c.indexOf('data:image') === 0) {
      if (storageMode !== 'idb') return c;
      return dataURLToBlob(c); // 导入 / 迁移的 dataURL 在此转为 Blob
    }
    return null;
  }

  function normalizeBook(raw) {
    if (!raw || typeof raw !== 'object') return null;
    let tags = Array.isArray(raw.tags) ? raw.tags : [];
    tags = [...new Set(
      tags.map(t => String(t).trim().replace(/^#+/, '').slice(0, MAX_TAG_LEN)).filter(Boolean)
    )].slice(0, MAX_TAGS_PER_BOOK);

    const pagesRead = raw.pagesRead == null ? null : clampInt(raw.pagesRead, 0, 1000000);
    const pagesTotal = raw.pagesTotal == null ? null : clampInt(raw.pagesTotal, 1, 1000000);
    const createdAt = Number(raw.createdAt) || Date.now();

    return {
      id: (typeof raw.id === 'string' && raw.id) ? raw.id : uid(),
      title: String(raw.title || '').trim().slice(0, 120) || '未命名',
      author: String(raw.author || '').trim().slice(0, 80),
      publisher: String(raw.publisher || '').trim().slice(0, 80),
      purchaseDate: normalizeDate(raw.purchaseDate),
      type: raw.type === 'ebook' ? 'ebook' : 'physical',
      status: STATUS_LABELS[raw.status] ? raw.status : 'unread',
      rating: clampInt(raw.rating, 0, 5) || 0,
      notes: String(raw.notes || '').slice(0, 500),
      cover: normalizeCover(raw.cover),
      tags: tags,
      progress: normalizeProgress(raw.progress, pagesRead, pagesTotal),
      history: Array.isArray(raw.history)
        ? raw.history.map(normalizeHistoryNode).filter(Boolean).sort((a, b) => a.time - b.time)
        : [], // v1.0 旧书无历史，自动补空数组
      startDate: normalizeDate(raw.startDate),
      finishDate: normalizeDate(raw.finishDate),
      seriesId: (typeof raw.seriesId === 'string' && raw.seriesId) ? raw.seriesId : null,
      // 自定义排序：缺省时用 createdAt，排序结果与旧版一致
      order: clampInt(raw.order, 0, 1e15) != null ? clampInt(raw.order, 0, 1e15) : createdAt,
      createdAt: createdAt
    };
  }

  // ---------- 阅读历史 ----------
  function progressKey(p) {
    if (!p) return '';
    return [p.type, p.value, p.total == null ? '' : p.total, p.unit || ''].join('|');
  }

  // 进度发生有效变化时记录节点；与上一节点相同（含未变化）不记录；清空进度不记录
  function recordProgressChange(book, prev, next) {
    if (!next) return;
    if (progressKey(prev) === progressKey(next)) return;
    if (!Array.isArray(book.history)) book.history = [];
    const last = book.history[book.history.length - 1];
    if (last && progressKey(last.progress) === progressKey(next)) return;
    book.history.push({
      time: Date.now(),
      progress: { type: next.type, value: next.value, total: next.total, unit: next.unit }
    });
  }

  // 按时间前缀（'2026' 或 '2026-08'）累计历史节点间的正向页数增量
  function historyPagesInPrefix(prefix) {
    let total = 0;
    books.forEach(b => {
      const nodes = (b.history || []).slice().sort((a, b) => (a.time || 0) - (b.time || 0));
      for (let i = 1; i < nodes.length; i++) {
        const prevP = nodes[i - 1].progress;
        const curP = nodes[i].progress;
        if (!prevP || !curP || curP.type !== 'page') continue;
        const ds = timeToDateStr(nodes[i].time);
        if (!ds || ds.indexOf(prefix) !== 0) continue;
        const delta = (curP.value || 0) - (prevP.value || 0);
        if (delta > 0) total += delta;
      }
    });
    return total;
  }

  // ---------- 系列 ----------
  function normalizeSeriesList(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter(s => s && typeof s === 'object' && String(s.name || '').trim())
      .map(s => ({
        id: (typeof s.id === 'string' && s.id) ? s.id : uid(),
        name: String(s.name).trim().slice(0, 40),
        desc: String(s.desc || '').trim().slice(0, 100),
        createdAt: Number(s.createdAt) || Date.now()
      }));
  }

  function getSeries(id) {
    return series.find(s => s.id === id) || null;
  }

  function saveSeries() {
    saveSetting('series', series);
  }

  // ---------- 进度 ----------
  function progressPercentOf(p) {
    if (!p) return null;
    if (p.type === 'percent') return Math.max(0, Math.min(100, p.value || 0));
    if (!p.total) return null;
    return Math.max(0, Math.min(100, Math.round((p.value || 0) / p.total * 100)));
  }

  function progressComplete(p) {
    if (!p) return p;
    if (p.type === 'percent') return Object.assign({}, p, { value: 100 });
    if (p.total) return Object.assign({}, p, { value: p.total });
    return p;
  }

  // 从一组表单控件收集进度；两项皆空返回 null
  function buildProgressFromInputs(typeEl, valueEl, totalEl, unitEl) {
    const type = PROGRESS_TYPES.indexOf(typeEl.value) >= 0 ? typeEl.value : 'percent';
    const hasValue = valueEl.value.trim() !== '';
    const hasTotal = type !== 'percent' && totalEl.value.trim() !== '';
    if (!hasValue && !hasTotal) return null;
    let value = hasValue ? clampInt(valueEl.value, 0, 1000000) : 0;
    let total = hasTotal ? clampInt(totalEl.value, 1, 1000000) : null;
    if (value == null) value = 0;
    if (type === 'percent') value = Math.min(100, value);
    else if (total != null && value > total) value = total;
    const unit = type === 'custom' ? (unitEl.value.trim().slice(0, 6) || '页') : '页';
    return { type: type, value: value, total: total, unit: unit };
  }

  // 状态变更联动：转“在读”补开始日期；转“已读”拉满进度 + 记完成日期；退出已读清完成日期
  function applyStatusTransition(book, newStatus, prevStatus) {
    book.status = newStatus;
    if (newStatus === 'reading' && (prevStatus === 'unread' || prevStatus == null)) {
      if (!book.startDate) book.startDate = todayStr();
    }
    if (newStatus === 'read') {
      if (!book.finishDate) book.finishDate = todayStr();
      if (book.progress) book.progress = progressComplete(book.progress);
    } else if (prevStatus === 'read') {
      book.finishDate = null; // 已读 → 在读/未读：清完成日期，进度与历史保留
    }
  }

  // ---------- 标签与颜色 ----------
  function normalizeTagColors(c) {
    return (c && typeof c === 'object' && !Array.isArray(c)) ? c : {};
  }

  function loadTagColors() {
    return normalizeTagColors(loadJSON(TAGCOLORS_KEY, {}));
  }

  function tagColor(tag) {
    if (Object.prototype.hasOwnProperty.call(tagColors, tag) &&
        TAG_PALETTE.indexOf(tagColors[tag]) >= 0) return tagColors[tag];
    let h = 0;
    for (let i = 0; i < tag.length; i++) h = (h * 31 + tag.charCodeAt(i)) >>> 0;
    return TAG_PALETTE[h % TAG_PALETTE.length];
  }

  function cycleTagColor(tag) {
    const next = TAG_PALETTE[(TAG_PALETTE.indexOf(tagColor(tag)) + 1) % TAG_PALETTE.length];
    tagColors[tag] = next;
    saveSetting('tagColors', tagColors);
    return next;
  }

  function getAllTags() {
    const freq = new Map();
    books.forEach(b => (b.tags || []).forEach(t => freq.set(t, (freq.get(t) || 0) + 1)));
    return [...freq.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh'))
      .map(e => e[0]);
  }

  // 标签重命名：全部书籍、颜色、视图、当前筛选同步更新
  function renameTagEverywhere(oldName, newName) {
    books.forEach(b => {
      if ((b.tags || []).indexOf(oldName) >= 0) {
        b.tags = b.tags.map(t => (t === oldName ? newName : t));
      }
    });
    if (Object.prototype.hasOwnProperty.call(tagColors, oldName)) {
      tagColors[newName] = tagColors[oldName];
      delete tagColors[oldName];
      saveSetting('tagColors', tagColors);
    }
    let viewChanged = false;
    views.forEach(v => {
      if (v.tag === oldName) { v.tag = newName; viewChanged = true; }
    });
    if (viewChanged) saveSetting('views', views);
    if (activeTag === oldName) activeTag = newName;
    if (modalTags.indexOf(oldName) >= 0) {
      modalTags = modalTags.map(t => (t === oldName ? newName : t));
    }
  }

  // ---------- 自定义视图 ----------
  function normalizeViewList(list) {
    if (!Array.isArray(list)) return [];
    return list
      .filter(x => x && typeof x.name === 'string' && x.name.trim())
      .slice(0, 20)
      .map(x => ({
        name: x.name.trim().slice(0, 20),
        filter: (typeof x.filter === 'string' && x.filter) ? x.filter : 'all',
        tag: (typeof x.tag === 'string' && x.tag) ? x.tag : null,
        series: (typeof x.series === 'string' && x.series) ? x.series : null,
        rating: (typeof x.rating === 'string' || typeof x.rating === 'number') ? String(x.rating) : '',
        sort: SORT_KEYS.indexOf(x.sort) >= 0 ? x.sort : 'default',
        initial: (typeof x.initial === 'string' && /^[A-Z]$/.test(x.initial)) ? x.initial : null
      }));
  }

  function loadViews() {
    return normalizeViewList(loadJSON(VIEWS_KEY, []));
  }

  function renderViewSelect() {
    els.viewSelect.innerHTML = '<option value="">自定义视图</option>' + views.map(v =>
      '<option value="' + escapeHtml(v.name) + '"' +
      (activeViewName === v.name ? ' selected' : '') + '>' +
      escapeHtml(v.name) + '</option>'
    ).join('');
  }

  function describeCurrentFilter() {
    const pill = els.filterPills.querySelector('.pill.active');
    const pillLabel = pill ? pill.textContent : '全部';
    const parts = [];
    if (activeSeriesId) {
      const s = getSeries(activeSeriesId);
      if (s) parts.push('系列·' + s.name);
    }
    parts.push(pillLabel);
    if (currentRating === 'none') parts.push('未评分');
    else if (currentRating) parts.push(currentRating + '星+');
    if (activeTag) parts.push('#' + activeTag);
    if (activeInitial) parts.push('作者 ' + activeInitial);
    if (currentSort !== 'default') {
      const opt = els.sortSelect.querySelector('option[value="' + currentSort + '"]');
      if (opt) parts.push(opt.textContent);
    }
    return parts.join(' · ');
  }

  function applyView(view) {
    currentFilter = FILTER_KEYS.indexOf(view.filter) >= 0 ? view.filter : 'all';
    activeTag = view.tag && getAllTags().indexOf(view.tag) >= 0 ? view.tag : null;
    activeSeriesId = view.series && getSeries(view.series) ? view.series : null;
    currentRating = view.rating || '';
    currentSort = SORT_KEYS.indexOf(view.sort) >= 0 ? view.sort : 'default';
    activeInitial = view.initial || null;
    els.ratingSelect.value = currentRating;
    els.sortSelect.value = currentSort;
    els.filterPills.querySelectorAll('.pill').forEach(p => {
      p.classList.toggle('active', p.dataset.filter === currentFilter);
    });
    renderSeriesSelect();
    activeViewName = view.name;
    renderViewSelect();
    render();
  }

  // ---------- 系列筛选 ----------
  function renderSeriesSelect() {
    const current = activeSeriesId || '';
    els.seriesSelect.innerHTML = '<option value="">全部系列</option>' + series.map(s =>
      '<option value="' + escapeHtml(s.id) + '"' + (current === s.id ? ' selected' : '') + '>' +
      escapeHtml(s.name) + '</option>'
    ).join('');
    els.seriesInfoBtn.hidden = !activeSeriesId;
  }

  // ---------- 排序 ----------
  function dateValueComparator(key, dir) {
    return (a, b) => {
      const av = a[key] || '';
      const bv = b[key] || '';
      if (!av && !bv) return 0;
      if (!av) return 1;  // 空日期稳定沉底
      if (!bv) return -1;
      if (av === bv) return 0;
      return (av < bv ? -1 : 1) * dir;
    };
  }

  function ratingValueComparator(dir) {
    return (a, b) => {
      const av = (a.rating || 0) >= 1 ? a.rating : null;
      const bv = (b.rating || 0) >= 1 ? b.rating : null;
      if (!av && !bv) return 0;
      if (!av) return 1;  // 未评分稳定沉底
      if (!bv) return -1;
      return (av - bv) * dir;
    };
  }

  // ---------- 渲染 ----------
  function getFilteredBooks() {
    const list = books
      .filter(b => {
        switch (currentFilter) {
          case 'physical': return b.type === 'physical';
          case 'ebook':    return b.type === 'ebook';
          case 'unread':   return b.status === 'unread';
          case 'reading':  return b.status === 'reading';
          case 'read':     return b.status === 'read';
          default:         return true;
        }
      })
      .filter(b => !activeTag || (b.tags || []).indexOf(activeTag) >= 0)
      .filter(b => !activeSeriesId || b.seriesId === activeSeriesId)
      .filter(b => {
        if (currentRating === 'none') return (b.rating || 0) < 1;
        if (currentRating) return (b.rating || 0) >= Number(currentRating);
        return true;
      })
      .filter(b => !activeInitial || authorInitial(b.author) === activeInitial)
      .filter(b => {
        if (!searchTokens.length) return true;
        // 多字段：标题、作者、标签、备注（想法存于备注）
        const hay = [b.title, b.author, (b.tags || []).join(' '), b.notes]
          .map(s => String(s || '').toLowerCase()).join(' ');
        return searchTokens.every(t => hay.indexOf(t) >= 0);
      })
      .sort((a, b) => (b.order || 0) - (a.order || 0) || (b.createdAt || 0) - (a.createdAt || 0));

    if (currentSort !== 'default') {
      const dir = currentSort.endsWith('-desc') ? -1 : 1;
      const key = currentSort.indexOf('purchase') === 0 ? 'purchaseDate'
        : currentSort.indexOf('finish') === 0 ? 'finishDate' : 'rating';
      list.sort(key === 'rating' ? ratingValueComparator(dir) : dateValueComparator(key, dir));
    }
    return list;
  }

  function progressPercentOfBook(book) { return progressPercentOf(book.progress); }

  function progressHtml(book, textContent) {
    const pct = progressPercentOfBook(book);
    if (pct == null) return '';
    return '<div class="card-progress" title="点击查看并修改进度">' +
             '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
             '<span class="progress-text">' + textContent + '</span>' +
           '</div>';
  }

  function cardProgressText(book) {
    const p = book.progress;
    if (!p) return '';
    if (p.type === 'custom' && p.total) return (p.value || 0) + '/' + p.total + (p.unit || '');
    const pct = progressPercentOfBook(book);
    return pct != null ? pct + '%' : '';
  }

  function renderStarsHtml(rating) {
    rating = Number(rating) || 0;
    if (rating < 1) return '<span class="rating-none">未评分</span>';
    let html = '<span class="stars" aria-label="' + rating + ' 星">';
    for (let i = 1; i <= 5; i++) {
      html += '<span class="star' + (i <= rating ? ' filled' : '') + '">' +
              (i <= rating ? '★' : '☆') + '</span>';
    }
    return html + '</span>';
  }

  function tagBadgeHtml(tag) {
    return '<span class="badge badge-tag tagc-' + tagColor(tag) + '">' + escapeHtml(tag) + '</span>';
  }

  function coverPlaceholderHtml(book, cls) {
    const title = book.title || '未命名';
    const firstChar = title.trim().charAt(0) || '书';
    const tone = coverTone(title);
    return '<div class="' + cls + '" style="background:' + tone.spine + '">' +
           '<span>' + escapeHtml(firstChar) + '</span></div>';
  }

  // 卡片底部轻量信息行：评分 + 购买日期，都为空时整行省略
  function cardSubRowHtml(book) {
    const rating = renderStarsHtml(book.rating);
    const date = book.purchaseDate
      ? '<span class="card-date">' + escapeHtml(book.purchaseDate) + '</span>'
      : '';
    if (!date && (Number(book.rating) || 0) < 1) return '';
    return '<div class="card-sub">' +
             '<span class="card-rating">' + rating + '</span>' + date +
           '</div>';
  }

  // 封面地址：回退模式直接用 dataURL；IndexedDB 模式按书籍 id 缓存 objectURL，
  // 同一 id 换了 Blob（重新上传）时自动重建，render 时清理已删除书籍的条目
  const coverUrls = new Map(); // bookId -> { src, blob }
  function coverSrcOf(book) {
    if (!book.cover) return '';
    if (typeof book.cover === 'string') return book.cover;
    let e = coverUrls.get(book.id);
    if (!e || e.blob !== book.cover) {
      if (e) URL.revokeObjectURL(e.src);
      e = { src: URL.createObjectURL(book.cover), blob: book.cover };
      coverUrls.set(book.id, e);
    }
    return e.src;
  }

  function pruneCoverUrls() {
    if (!coverUrls.size) return;
    const alive = new Set(books.map(b => b.id));
    coverUrls.forEach((e, id) => {
      if (!alive.has(id)) {
        URL.revokeObjectURL(e.src);
        coverUrls.delete(id);
      }
    });
  }

  function createCardHtml(book) {
    const title = book.title || '未命名';
    // 封面懒加载：src 延迟到进入视口再赋值（见 setupLazyCovers）；加载失败自动降级为占位封面
    const cover = book.cover
      ? '<img class="card-cover-img" data-src="' + escapeHtml(coverSrcOf(book)) + '" alt="' + escapeHtml(title) + ' 封面">'
      : coverPlaceholderHtml(book, 'card-cover-placeholder');

    // 标签芯片：最多显示 2 个，其余折叠
    const tags = book.tags || [];
    let tagsHtml = '';
    if (tags.length) {
      tagsHtml = tags.slice(0, 2).map(tagBadgeHtml).join('');
      if (tags.length > 2) tagsHtml += '<span class="badge badge-tag">+' + (tags.length - 2) + '</span>';
    }

    const progressText = cardProgressText(book);
    const isRead = book.status === 'read';
    const isSelected = batchMode && selectedIds.has(book.id);
    return (
      '<article class="card' + (isRead ? ' card--read' : '') + (isSelected ? ' selected' : '') +
        '" data-id="' + book.id + '" tabindex="0">' +
        '<div class="card-cover">' + cover +
          (isRead ? '<div class="cover-overlay"></div><span class="read-mark" title="已读完">✓</span>' : '') +
          (batchMode ? '<div class="card-select-mark">✓</div>' : '') +
          '<div class="card-actions">' +
            '<button class="card-btn" type="button" data-action="up" title="上移" aria-label="上移">↑</button>' +
            '<button class="card-btn" type="button" data-action="down" title="下移" aria-label="下移">↓</button>' +
            '<button class="card-btn" type="button" data-action="edit" title="编辑" aria-label="编辑">✏️</button>' +
            '<button class="card-btn" type="button" data-action="delete" title="删除" aria-label="删除">🗑️</button>' +
          '</div>' +
        '</div>' +
        '<div class="card-body">' +
          '<h3 class="card-title" title="' + escapeHtml(title) + '">' + escapeHtml(title) + '</h3>' +
          '<p class="card-author">' + escapeHtml(book.author || '佚名') + '</p>' +
          '<div class="card-meta">' +
            '<span class="badge badge-type-' + (book.type || 'physical') + '">' + (TYPE_LABELS[book.type] || book.type) + '</span>' +
            '<span class="badge badge-status-' + (book.status || 'unread') + '">' + (STATUS_LABELS[book.status] || book.status) + '</span>' +
            tagsHtml +
          '</div>' +
          cardSubRowHtml(book) +
          (progressText ? progressHtml(book, progressText) : '') +
        '</div>' +
      '</article>'
    );
  }

  function renderTagFilters(allTags) {
    if (!allTags.length) {
      els.tagFilters.hidden = true;
      els.tagFilters.innerHTML = '';
      return;
    }
    els.tagFilters.hidden = false;
    els.tagFilters.innerHTML = allTags.map(t => {
      const active = activeTag === t;
      return '<button class="pill pill-tag tagc-' + tagColor(t) +
        (active ? ' active' : '') + '" type="button" data-tag="' + escapeHtml(t) + '">#' +
        escapeHtml(t) + '</button>';
    }).join('');
  }

  // 封面懒加载（进入视口再加载），并为虚拟滚动预留结构：
  // 数据量增大后可在此把“全量 innerHTML”换成窗口化渲染，只挂载可视卡片。
  let coverObserver = null;
  function handleCoverImgError(img) {
    const card = img.closest('.card');
    const book = card && books.find(b => b.id === card.dataset.id);
    if (book) img.replaceWith(coverPlaceholderHtmlToEl(book));
  }
  function coverPlaceholderHtmlToEl(book) {
    const wrap = document.createElement('div');
    wrap.innerHTML = coverPlaceholderHtml(book, 'card-cover-placeholder');
    return wrap.firstChild;
  }
  function setupLazyCovers() {
    const imgs = els.grid.querySelectorAll('img[data-src]');
    const fail = img => {
      img.classList.remove('loaded');
      handleCoverImgError(img);
    };
    if (!('IntersectionObserver' in window)) {
      imgs.forEach(img => {
        img.addEventListener('error', () => fail(img), { once: true });
        img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
        img.src = img.dataset.src;
      });
      return;
    }
    if (!coverObserver) {
      coverObserver = new IntersectionObserver(entries => {
        entries.forEach(entry => {
          if (!entry.isIntersecting) return;
          const img = entry.target;
          img.addEventListener('load', () => img.classList.add('loaded'), { once: true });
          img.addEventListener('error', () => fail(img), { once: true });
          img.src = img.dataset.src;
          coverObserver.unobserve(img);
        });
      }, { rootMargin: '120px' });
    }
    coverObserver.disconnect();
    imgs.forEach(img => coverObserver.observe(img));
  }

  function renderLetterBar() {
    const prev = activeInitial;
    activeInitial = null;
    const pool = getFilteredBooks();
    activeInitial = prev;
    const counts = {};
    pool.forEach(b => {
      const letter = authorInitial(b.author);
      counts[letter] = (counts[letter] || 0) + 1;
    });
    const allBtn = '<button class="letter-btn' + (activeInitial ? '' : ' active') +
      '" type="button" data-initial="" role="tab" aria-selected="' + (!activeInitial) + '">全部</button>';
    const letters = LETTERS.map(letter => {
      const n = counts[letter] || 0;
      return '<button class="letter-btn' + (activeInitial === letter ? ' active' : '') +
        (n ? ' has-books' : ' is-empty') + '" type="button" data-initial="' + letter +
        '" role="tab" aria-selected="' + (activeInitial === letter) + '" title="' +
        (n ? (n + ' 本') : '没有这个字母的书') + '">' + letter + '</button>';
    }).join('');
    els.letterBar.innerHTML = allBtn + letters;
  }

  function syncLayoutButtons() {
    const shelf = layoutMode === 'shelf';
    els.layoutShelfBtn.classList.toggle('active', shelf);
    els.layoutGalleryBtn.classList.toggle('active', !shelf);
    els.layoutShelfBtn.setAttribute('aria-pressed', String(shelf));
    els.layoutGalleryBtn.setAttribute('aria-pressed', String(!shelf));
    document.body.classList.toggle('layout-shelf', shelf);
    document.body.classList.toggle('layout-gallery', !shelf);
  }

  function spineHeight(title) {
    const t = title || '';
    let sum = 0;
    for (let i = 0; i < t.length; i++) sum += t.charCodeAt(i);
    return 320 + (sum % 40);
  }

  function shelfFrontHtml(book) {
    const title = book.title || '未命名';
    const tone = coverTone(title);
    if (book.cover) {
      return '<span class="spine-front" style="background:' + tone.face + '">' +
        '<img class="spine-front-img" alt="' + escapeHtml(title) + ' 封面" src="' + escapeHtml(coverSrcOf(book)) + '">' +
        '</span>';
    }
    return '<span class="spine-front spine-front-plain" style="background:' + tone.face + ';color:' + tone.ink + '">' +
      '<span class="spine-front-title">' + escapeHtml(title) + '</span>' +
      '<span class="spine-front-author">' + escapeHtml(book.author || '佚名') + '</span>' +
      '</span>';
  }

  function shelfBookHtml(book) {
    const title = book.title || '未命名';
    const tone = coverTone(title);
    const picked = batchMode && selectedIds.has(book.id);
    return '<button class="spine-book' + (picked ? ' is-picked' : '') + '" type="button" data-id="' +
      book.id + '" style="--spine:' + tone.spine + ';--book-h:' + spineHeight(title) + 'px">' +
      '<span class="book-pivot">' +
        shelfFrontHtml(book) +
        '<span class="spine-copy">' +
          '<span class="spine-title">' + escapeHtml(title) + '</span>' +
          '<span class="spine-author">' + escapeHtml(book.author || '佚名') + '</span>' +
          (book.status === 'read' ? '<span class="spine-read" title="已读完">读</span>' : '') +
          (batchMode ? '<span class="spine-pick">✓</span>' : '') +
        '</span>' +
      '</span>' +
      '</button>';
  }

  function shelfCaptionHtml(book) {
    if (!book) return '';
    const bits = [
      escapeHtml(book.author || '佚名'),
      escapeHtml(STATUS_LABELS[book.status] || ''),
      escapeHtml(progressLabel(book))
    ];
    return '<h2 class="shelf-caption-title">' + escapeHtml(book.title || '未命名') + '</h2>' +
      '<p class="shelf-caption-meta">' + bits.filter(Boolean).join(' · ') + '</p>' +
      '<div class="shelf-caption-actions">' +
        '<button class="btn btn-primary" type="button" data-shelf-action="open">打开</button>' +
        '<button class="btn btn-ghost" type="button" data-shelf-action="edit">编辑</button>' +
        '<button class="btn btn-ghost" type="button" data-shelf-action="delete">删除</button>' +
      '</div>';
  }

  function shelfSig(list) {
    return list.map(b => [
      b.id, b.title, b.author, b.status,
      b.cover ? (typeof b.cover === 'string' ? b.cover.length : (b.cover.size || 1)) : 0,
      batchMode ? 1 : 0,
      (b.tags || []).join(',')
    ].join('\u001f')).join('\u001e');
  }

  function ensureShelfFocus(list) {
    if (!list.length) { shelfFocusId = null; return; }
    if (!list.some(b => b.id === shelfFocusId)) {
      shelfFocusId = list[Math.floor((list.length - 1) / 2)].id;
    }
  }

  function updateShelfSelection(opts) {
    const scroll = !opts || opts.scroll !== false;
    const nodes = els.shelfStage.querySelectorAll('.spine-book');
    nodes.forEach(el => {
      const on = el.dataset.id === shelfFocusId;
      el.classList.toggle('is-selected', on);
      el.setAttribute('aria-current', on ? 'true' : 'false');
    });
    const cap = els.shelfStage.querySelector('.shelf-caption');
    const book = books.find(b => b.id === shelfFocusId);
    if (cap) cap.innerHTML = shelfCaptionHtml(book);
    if (!scroll) return;
    const sel = els.shelfStage.querySelector('.spine-book.is-selected');
    const row = sel && sel.parentElement;
    if (sel && row && row.scrollTo) {
      const left = sel.offsetLeft - (row.clientWidth - sel.offsetWidth) / 2;
      row.scrollTo({ left: Math.max(0, left) });
    }
  }

  function renderShelf(list) {
    ensureShelfFocus(list);
    const sig = shelfSig(list);
    if (els.shelfStage.dataset.sig === sig && els.shelfStage.querySelector('.spine-book')) {
      updateShelfSelection();
      return;
    }
    els.shelfStage.dataset.sig = sig;
    const token = ++shelfAnimToken;
    const book = books.find(b => b.id === shelfFocusId);
    els.shelfStage.innerHTML =
      '<div class="shelf-scene">' +
        '<div class="shelf-row">' + list.map(shelfBookHtml).join('') + '</div>' +
      '</div>' +
      '<div class="shelf-nav-row">' +
        '<button class="shelf-nav shelf-nav-prev" type="button" data-shelf-action="prev" aria-label="上一本">‹</button>' +
        '<button class="shelf-nav shelf-nav-next" type="button" data-shelf-action="next" aria-label="下一本">›</button>' +
      '</div>' +
      '<div class="shelf-caption">' + shelfCaptionHtml(book) + '</div>' +
      '<p class="shelf-hint">点书脊把封面转过来，再点一次展开。方向键换书，Enter 打开。</p>';
    const motion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (motion) {
      updateShelfSelection();
      return;
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (token !== shelfAnimToken) return;
      updateShelfSelection();
    }));
  }

  function render() {
    pruneCoverUrls(); // 已删除书籍的封面 objectURL 及时回收
    // 活动标签可能已随书籍删除/修改而消失
    const allTags = getAllTags();
    if (activeTag && allTags.indexOf(activeTag) < 0) {
      activeTag = null;
      if (activeViewName) { activeViewName = null; renderViewSelect(); }
    }

    const list = getFilteredBooks();
    els.resultCount.textContent = '共 ' + list.length + ' 本' +
      (activeInitial ? ' · 作者 ' + activeInitial : '');
    renderLetterBar();
    syncLayoutButtons();
    renderTagFilters(allTags);
    renderSeriesSelect();
    if (batchMode) updateBatchBar();

    if (layoutMode === 'gallery') {
      els.shelfStage.hidden = true;
      els.grid.hidden = list.length === 0;
      els.grid.innerHTML = list.map(createCardHtml).join('');
      setupLazyCovers();
    } else {
      els.grid.hidden = true;
      els.grid.innerHTML = '';
      els.shelfStage.hidden = list.length === 0;
      if (list.length) renderShelf(list);
      else {
        els.shelfStage.innerHTML = '';
        els.shelfStage.dataset.sig = '';
      }
    }

    const isEmptyView = currentFilter === 'all' && !searchQuery.trim() && !activeTag &&
      !activeSeriesId && !activeInitial && !currentRating;
    if (list.length === 0) {
      if (isEmptyView && books.length === 0) {
        els.emptyState.innerHTML =
          '<span class="empty-icon">📖</span>' +
          '<p class="empty-title">书架还是空的</p>' +
          '<p class="empty-desc">添加一本自己的书，或先放上四大名著看看效果</p>' +
          '<div class="empty-actions">' +
            '<button class="btn btn-primary" type="button" id="emptyAddBtn">＋ 添加第一本书</button>' +
            '<button class="btn btn-ghost" type="button" id="emptySampleBtn">加载示例</button>' +
          '</div>';
      } else {
        els.emptyState.innerHTML =
          '<span class="empty-icon">🔍</span>' +
          '<p class="empty-title">没有找到符合条件的书籍</p>' +
          '<p class="empty-desc">换个关键词，或调整上方的筛选条件试试</p>';
      }
      els.emptyState.hidden = false;
    } else {
      els.emptyState.hidden = true;
      els.emptyState.innerHTML = '';
    }
  }

  // 示例书：按固定 id 补缺，不删除、不改写用户已有的书。
  function loadSampleBooks(opts) {
    opts = opts || {};
    const missing = SHELF_LOOK.samples.filter(s => !books.some(b => b.id === s.id));
    if (!missing.length) {
      if (!opts.silent) showToast('示例书已经在书架上');
      return 0;
    }
    let seriesId = null;
    const existing = series.find(s => s.id === 'sample-series-classics' || s.name === '四大名著');
    if (existing) seriesId = existing.id;
    else {
      seriesId = 'sample-series-classics';
      series.push({
        id: seriesId,
        name: '四大名著',
        desc: '示例系列，可以改名或删除',
        createdAt: Date.now()
      });
      saveSeries();
    }
    const now = Date.now();
    SHELF_LOOK.samples.forEach((s, i) => {
      if (books.some(b => b.id === s.id)) return;
      books.push(normalizeBook({
        id: s.id,
        title: s.title,
        author: s.author,
        publisher: s.publisher,
        purchaseDate: s.purchaseDate || null,
        type: 'physical',
        status: s.status,
        rating: s.rating || 0,
        notes: s.notes,
        cover: null,
        tags: (s.tags || []).slice(),
        progress: s.progress,
        history: [],
        startDate: s.startDate || null,
        finishDate: s.finishDate || null,
        seriesId: seriesId,
        order: now + (SHELF_LOOK.samples.length - i) * 1000,
        createdAt: now - i * 1000
      }));
    });
    saveBooks();
    if (!opts.silent) showToast('已放入示例书，原来的书都还在');
    return missing.length;
  }

  // 只在书架完全是空的、且还没放过示例时写入。删光之后不会自动再塞回来。
  function maybeSeedEmptyShelf() {
    if (books.length > 0 || meta.spineSamplesLoaded) return;
    const n = loadSampleBooks({ silent: true });
    if (n > 0) {
      meta.spineSamplesLoaded = true;
      saveSetting('meta', meta);
      showToast('书架是空的，已放上四大名著示例');
    }
  }

  // ---------- Toast ----------
  let toastTimer = null;
  function showToast(msg) {
    els.toast.textContent = msg;
    els.toast.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('show'), 2200);
  }

  // ---------- 主题 ----------
  function persistTheme(theme) {
    if (!storageReady) return;
    if (storageMode === 'idb') {
      idbSaveSetting('theme', theme).then(() => {});
    } else {
      try { localStorage.setItem(THEME_KEY, theme); } catch (e) { /* 忽略 */ }
    }
  }

  function applyTheme(theme) {
    themePref = theme;
    document.documentElement.dataset.theme = theme;
    els.themeToggle.textContent = theme === 'dark' ? '☀️' : '🌙';
    els.themeToggle.setAttribute('aria-label',
      theme === 'dark' ? '切换到浅色模式' : '切换到深色模式');
    persistTheme(theme);
  }

  // ---------- 壁纸 / 外观 ----------
  // 壁纸规范化：IndexedDB 模式存 Blob；allowDataURL 为真时接受旧格式 dataURL
  function normalizeWallpaper(w, allowDataURL) {
    const base = { data: null, blur: 0, dim: 0 };
    if (!w || typeof w !== 'object') return base;
    let data = null;
    if (w.data instanceof Blob && w.data.type && w.data.type.indexOf('image/') === 0) data = w.data;
    else if (allowDataURL && typeof w.data === 'string' && w.data.indexOf('data:image') === 0) data = w.data;
    return { data: data, blur: clampInt(w.blur, 0, 20) || 0, dim: clampInt(w.dim, 0, 90) || 0 };
  }

  // 壁纸地址：回退模式直接用 dataURL；IndexedDB 模式按 Blob 身份缓存 objectURL
  let wallpaperUrlEntry = null;
  function wallpaperSrc() {
    const d = wallpaper.data;
    if (!d) return '';
    if (typeof d === 'string') return d;
    if (!wallpaperUrlEntry || wallpaperUrlEntry.blob !== d) {
      if (wallpaperUrlEntry) URL.revokeObjectURL(wallpaperUrlEntry.src);
      wallpaperUrlEntry = { src: URL.createObjectURL(d), blob: d };
    }
    return wallpaperUrlEntry.src;
  }

  function applyWallpaper() {
    const src = wallpaperSrc();
    if (src) {
      els.wallpaperLayer.hidden = false;
      els.wallpaperImg.style.backgroundImage = 'url("' + src + '")';
      els.wallpaperThumb.style.backgroundImage = 'url("' + src + '")';
      els.wallpaperThumb.classList.add('has-image');
    } else {
      els.wallpaperLayer.hidden = true;
      els.wallpaperImg.style.backgroundImage = '';
      els.wallpaperThumb.style.backgroundImage = '';
      els.wallpaperThumb.classList.remove('has-image');
    }
    document.documentElement.style.setProperty('--wp-blur', wallpaper.blur + 'px');
    document.documentElement.style.setProperty('--wp-dim', String(wallpaper.dim / 100));
    els.blurRange.value = wallpaper.blur;
    els.dimRange.value = wallpaper.dim;
    els.blurValue.textContent = wallpaper.blur + 'px';
    els.dimValue.textContent = wallpaper.dim + '%';
  }

  function saveWallpaper() {
    saveSetting('wallpaper', wallpaper);
  }

  function scheduleSaveWallpaper() {
    clearTimeout(wallpaperSaveTimer);
    wallpaperSaveTimer = setTimeout(saveWallpaper, 300);
  }

  function estimateStorageKB() {
    if (storageMode === 'ls') {
      let chars = 0;
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k.indexOf('bookshelf') === 0 || k === BACKUP_KEY) {
          chars += k.length + (localStorage.getItem(k) || '').length;
        }
      }
      return Math.max(1, Math.round(chars * 2 / 1024)); // UTF-16 约 2 字节/字符
    }
    // IndexedDB 模式：书籍记录 + 封面 Blob + 主要设置，内存估算
    let bytes = 0;
    books.forEach(b => {
      bytes += JSON.stringify(bookStoreRecord(b)).length * 2;
      if (b.cover instanceof Blob) bytes += b.cover.size;
    });
    bytes += JSON.stringify(series).length * 2 + JSON.stringify(views).length * 2;
    if (wallpaper.data instanceof Blob) bytes += wallpaper.data.size;
    return Math.max(1, Math.round(bytes / 1024));
  }

  function updateSettingsDataInfo() {
    const kb = estimateStorageKB();
    els.storageEstimate.textContent = '书架数据占用约 ' + kb + ' KB' +
      (storageMode === 'idb' ? '（IndexedDB 存储）' : '（localStorage 总配额约 5 MB）');
    if (storageMode === 'idb' && navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(est => {
        if (est && est.quota) {
          els.storageEstimate.textContent = '书架数据占用约 ' + kb +
            ' KB（IndexedDB 存储，站点配额约 ' + Math.round(est.quota / 1048576) + ' MB）';
        }
      }).catch(() => { /* 拿不到配额就保留基础文案 */ });
    }
    if (meta.lastExportAt) {
      const days = Math.floor((Date.now() - meta.lastExportAt) / 86400000);
      els.lastExportInfo.textContent = '上次导出：' + new Date(meta.lastExportAt).toLocaleString() +
        (days >= 7 ? '（已超过 7 天，建议重新导出备份）' : '');
      els.lastExportInfo.classList.toggle('warn', days >= 7);
    } else {
      els.lastExportInfo.textContent = '尚未导出过备份，建议先导出一份 JSON 留存';
      els.lastExportInfo.classList.add('warn');
    }
  }

  function openSettings() {
    applyWallpaper(); // 打开时同步控件状态
    updateSettingsDataInfo();
    els.settingsModal.hidden = false;
    document.body.classList.add('modal-open');
  }

  function closeSettings() {
    animateCloseOverlay(els.settingsModal);
  }

  // ---------- 阅读统计与年度目标 ----------
  function normalizeGoal(g) {
    const year = new Date().getFullYear();
    if (g && typeof g === 'object' && g.year === year && clampInt(g.target, 0, 10000) != null) {
      return { year: year, target: clampInt(g.target, 0, 10000) };
    }
    return { year: year, target: 0 }; // 无目标或跨年自动归零
  }

  function loadGoal() {
    return normalizeGoal(loadJSON(GOAL_KEY, null));
  }

  function computeStats() {
    const now = new Date();
    const yPrefix = now.getFullYear() + '-';
    const mPrefix = yPrefix + String(now.getMonth() + 1).padStart(2, '0') + '-';
    const read = books.filter(b => b.status === 'read');
    const rated = books.filter(b => (b.rating || 0) >= 1);
    const tagFreq = new Map();
    read.forEach(b => (b.tags || []).forEach(t => tagFreq.set(t, (tagFreq.get(t) || 0) + 1)));
    return {
      finishedThisYear: read.filter(b => b.finishDate && b.finishDate.indexOf(yPrefix) === 0).length,
      finishedThisMonth: read.filter(b => b.finishDate && b.finishDate.indexOf(mPrefix) === 0).length,
      reading: books.filter(b => b.status === 'reading').length,
      unread: books.filter(b => b.status === 'unread').length,
      avgRating: rated.length ? rated.reduce((s, b) => s + b.rating, 0) / rated.length : null,
      topTags: [...tagFreq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)
    };
  }

  function renderStats() {
    const s = computeStats();
    const now = new Date();
    const yearStr = String(now.getFullYear());
    const monthStr = yearStr + '-' + String(now.getMonth() + 1).padStart(2, '0');
    els.goalYearLabel.textContent = goal.year;
    els.goalInput.value = goal.target || '';
    const done = s.finishedThisYear;
    const pct = goal.target > 0 ? Math.min(100, Math.round(done / goal.target * 100)) : 0;
    els.goalBar.style.width = pct + '%';
    els.goalText.textContent = goal.target > 0
      ? '已完成 ' + done + ' / ' + goal.target + ' 本（' + pct + '%）'
      : '今年已读完 ' + done + ' 本（还未设置目标）';

    els.statFinishedYear.textContent = s.finishedThisYear;
    els.statFinishedMonth.textContent = s.finishedThisMonth;
    els.statReading.textContent = s.reading;
    els.statUnread.textContent = s.unread;
    els.statAvg.textContent = s.avgRating != null ? s.avgRating.toFixed(1) : '—';
    els.statPagesMonth.textContent = historyPagesInPrefix(monthStr);
    els.statPagesYear.textContent = historyPagesInPrefix(yearStr);

    const max = s.topTags.length ? s.topTags[0][1] : 0;
    els.statsTags.innerHTML = s.topTags.length
      ? s.topTags.map(pair => {
          const t = pair[0], n = pair[1];
          return '<div class="tag-stat">' +
                   tagBadgeHtml(t) +
                   '<div class="progress-track"><div class="progress-fill" style="width:' +
                     (max ? Math.round(n / max * 100) : 0) + '%"></div></div>' +
                   '<span class="progress-text">' + n + '</span>' +
                 '</div>';
        }).join('')
      : '<p class="cover-hint">读完的书还没有标签</p>';
  }

  function openStats() {
    renderStats();
    els.statsModal.hidden = false;
    document.body.classList.add('modal-open');
  }

  function closeStats() {
    animateCloseOverlay(els.statsModal);
  }

  // ---------- 系列详情 ----------
  function openSeriesDetail() {
    const s = getSeries(activeSeriesId);
    if (!s) return;
    els.seriesModalTitle.textContent = '系列 · ' + s.name;
    els.seriesNameInput.value = s.name;
    els.seriesDescInput.value = s.desc || '';
    renderSeriesDetailBooks();
    els.seriesModal.hidden = false;
    document.body.classList.add('modal-open');
  }

  function closeSeriesModal() {
    animateCloseOverlay(els.seriesModal);
  }

  function renderSeriesDetailBooks() {
    const s = getSeries(activeSeriesId);
    if (!s) return;
    let list = books.filter(b => b.seriesId === s.id);
    const sort = els.seriesSortSelect.value || 'added';
    if (sort === 'purchase') {
      list = list.slice().sort(dateValueComparator('purchaseDate', 1));
    } else if (sort === 'readorder') {
      // 阅读顺序：读完时间优先，其次开始时间，未读排最后
      list = list.slice().sort((a, b) => {
        const ka = a.finishDate || a.startDate || '9999-99-99';
        const kb = b.finishDate || b.startDate || '9999-99-99';
        return ka < kb ? -1 : ka > kb ? 1 : 0;
      });
    } else if (sort === 'custom') {
      list = list.slice().sort((a, b) => (b.order || 0) - (a.order || 0));
    } else {
      list = list.slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    }

    const finished = list.filter(b => b.status === 'read').length;
    const readingN = list.filter(b => b.status === 'reading').length;
    const unreadN = list.length - finished - readingN;
    const pages = list.reduce((sum, b) => {
      const p = b.progress;
      if (!p || p.type !== 'page' || !p.value) return sum;
      return sum + (p.total ? Math.min(p.value, p.total) : p.value);
    }, 0);
    const pct = list.length ? Math.round(finished / list.length * 100) : 0;

    els.seriesTotalProgress.innerHTML =
      '<div class="progress-track"><div class="progress-fill" style="width:' + pct + '%"></div></div>' +
      '<span class="progress-text">已读 ' + finished + ' / 共 ' + list.length + ' 本（' + pct + '%）</span>';
    els.seriesCounts.textContent = '在读 ' + readingN + ' · 未读 ' + unreadN +
      (pages ? ' · 累计阅读 ' + pages + ' 页' : '');

    els.seriesBookList.innerHTML = list.length
      ? list.map(b => {
          const pt = cardProgressText(b);
          return '<div class="series-book-row">' +
                   '<span class="series-book-title">' + escapeHtml(b.title) + '</span>' +
                   '<span class="series-book-meta"><span class="progress-text">' +
                     (b.status === 'read' ? '已读完' : (pt ? pt : STATUS_LABELS[b.status])) +
                   '</span></span>' +
                 '</div>';
        }).join('')
      : '<p class="cover-hint">这个系列还没有书，编辑书籍时选择它即可加入。</p>';
  }

  // ---------- 通用确认弹窗（标题 + 文案 + 可选输入框 + 动态按钮组） ----------
  function openConfirm(opts) {
    els.confirmTitle.textContent = opts.title || '确认操作';
    els.confirmText.textContent = opts.text || '';
    if (opts.input) {
      els.confirmInput.hidden = false;
      els.confirmInput.value = opts.input.value || '';
      els.confirmInput.placeholder = opts.input.placeholder || '';
    } else {
      els.confirmInput.hidden = true;
      els.confirmInput.value = '';
    }
    const buttons = opts.buttons ||
      [{ label: '取消', value: null, kind: 'ghost' }, { label: '确定', value: 'ok', kind: 'primary' }];
    els.confirmButtons.innerHTML = buttons.map(b => {
      const cls = b.kind === 'danger' ? 'btn-danger' : b.kind === 'primary' ? 'btn-primary' : 'btn-ghost';
      return '<button class="btn ' + cls + '" type="button" data-confirm-value="' +
        escapeHtml(String(b.value)) + '">' + escapeHtml(b.label) + '</button>';
    }).join('');
    confirmCallback = opts.onConfirm || null;
    els.confirmModal.hidden = false;
    document.body.classList.add('modal-open');
    if (opts.input) els.confirmInput.focus();
  }

  function closeConfirm() {
    animateCloseOverlay(els.confirmModal);
    confirmCallback = null;
  }

  function openDeleteConfirm(id) {
    const book = books.find(b => b.id === id);
    if (!book) return;
    openConfirm({
      title: '删除书籍',
      text: '确定要删除《' + (book.title || '未命名') + '》吗？删除后无法恢复。',
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: '删除', value: 'delete', kind: 'danger' }
      ],
      onConfirm: function (v) {
        if (v !== 'delete') return;
        books = books.filter(b => b.id !== id);
        selectedIds.delete(id);
        saveBooks();
        render();
        updateBatchBar();
        showToast('已删除《' + book.title + '》');
      }
    });
  }

  // ---------- 导出 / 导入 ----------
  // 备份格式与 v1.1 保持一致：书籍 cover 为内嵌 dataURL，新旧备份互通
  async function buildExportPayload() {
    const outBooks = [];
    for (let i = 0; i < books.length; i++) {
      const b = books[i];
      if (b.cover instanceof Blob) {
        let dataUrl = null;
        try { dataUrl = await blobToDataURL(b.cover); } catch (e) { dataUrl = null; }
        outBooks.push(Object.assign({}, b, { cover: dataUrl }));
      } else {
        outBooks.push(b);
      }
    }
    return {
      app: 'reading-corner',
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      books: outBooks,
      series: series
    };
  }

  async function exportData() {
    if (books.length === 0) {
      showToast('书架还是空的，没有数据可导出');
      return;
    }
    const payload = await buildExportPayload();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const d = new Date();
    const stamp = d.getFullYear() + '-' +
      String(d.getMonth() + 1).padStart(2, '0') + '-' +
      String(d.getDate()).padStart(2, '0') + '-' +
      String(d.getHours()).padStart(2, '0') +
      String(d.getMinutes()).padStart(2, '0');
    a.href = url;
    a.download = 'my-bookshelf-' + stamp + '.json';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    meta.lastExportAt = Date.now();
    saveSetting('meta', meta);
    showToast('已导出 ' + books.length + ' 本书的数据');
  }

  function fallbackCopyText(text, done) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      done();
    } catch (e) {
      showToast('复制失败，请改用「导出」按钮');
    }
    ta.remove();
  }

  async function copyDataToClipboard() {
    const text = JSON.stringify(await buildExportPayload(), null, 2);
    const done = () => showToast('书架 JSON 已复制到剪贴板');
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done, () => fallbackCopyText(text, done));
    } else {
      fallbackCopyText(text, done);
    }
  }

  // 书籍同一性判断：id 相同，或书名+作者完全一致（跨设备导入 id 不同也算冲突）
  function isSameBook(a, b) {
    if (a.id && b.id && a.id.toLowerCase() === b.id.toLowerCase()) return true;
    const ta = String(a.title || '').trim().toLowerCase();
    const tb = String(b.title || '').trim().toLowerCase();
    if (!ta || ta !== tb) return false;
    const aa = String(a.author || '').trim().toLowerCase();
    const ab = String(b.author || '').trim().toLowerCase();
    return aa === ab;
  }

  async function applyImport(incoming, importedSeries, mode) {
    // 写入前备份当前完整数据（含封面）到临时键；成功后清理，失败保留以便手动恢复
    try {
      localStorage.setItem(BACKUP_KEY, JSON.stringify(await buildExportPayload()));
    } catch (e) { /* 备份写不进时仍有内存快照兜底 */ }
    const snapshotBooks = books.slice();
    const snapshotSeries = series.slice();

    let added = 0;
    if (mode === 'overwrite') {
      books = incoming.slice();
      series = importedSeries.slice();
      // 清理指向不存在系列的孤儿引用
      books.forEach(b => {
        if (b.seriesId && !series.some(s => s.id === b.seriesId)) b.seriesId = null;
      });
    } else {
      importedSeries.forEach(s => {
        if (!series.some(x => x.id === s.id)) series.push(s);
      });
      incoming.forEach(nb => {
        if (!books.some(b => isSameBook(b, nb))) { books.push(nb); added++; }
      });
    }

    if (!(await persistAllWithSeries())) {
      books = snapshotBooks; // 写入失败（容量不足等）回滚内存；IndexedDB 事务原子性保证旧数据未动
      series = snapshotSeries;
      render();
      return;
    }
    localStorage.removeItem(BACKUP_KEY); // 导入成功，清理临时备份
    render();
    showToast(mode === 'overwrite'
      ? '导入完成：书架已替换为备份数据，共 ' + books.length + ' 本'
      : '导入完成：新增 ' + added + ' 本');
  }

  function importFromText(text) {
    let incoming, importedSeries;
    try {
      const data = JSON.parse(text);
      const arr = Array.isArray(data) ? data
        : (data && Array.isArray(data.books)) ? data.books : null;
      if (!arr) throw new Error('bad format');
      incoming = arr.map(normalizeBook).filter(Boolean);
      importedSeries = normalizeSeriesList(data && Array.isArray(data.series) ? data.series : []);
    } catch (err) {
      showToast('导入失败：不是有效的备份文件，原数据未改动');
      return;
    }
    if (!incoming.length) {
      showToast('备份文件中没有书籍数据，原数据未改动');
      return;
    }

    const conflicts = incoming.filter(nb => books.some(b => isSameBook(b, nb))).length;
    const fresh = incoming.length - conflicts;
    openConfirm({
      title: '导入数据',
      text: '检测到 ' + incoming.length + ' 本书：新增 ' + fresh + ' 本、与现有书架冲突 ' + conflicts +
            ' 本（按 ID 或书名+作者判断）。「全部覆盖」会用导入内容替换整个书架；「仅新增」只添加不冲突的新书。',
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: '仅新增', value: 'addOnly', kind: 'ghost' },
        { label: '全部覆盖', value: 'overwrite', kind: 'primary' }
      ],
      onConfirm: function (mode) {
        if (mode === 'addOnly' || mode === 'overwrite') applyImport(incoming, importedSeries, mode);
      }
    });
  }

  // ---------- 弹窗关闭动画 ----------
  function animateCloseOverlay(overlay) {
    overlay.classList.add('modal-closing');
    setTimeout(() => {
      overlay.hidden = true;
      overlay.classList.remove('modal-closing');
      const anyOpen = [els.bookModal, els.detailModal, els.confirmModal,
                       els.settingsModal, els.statsModal, els.seriesModal].some(m => !m.hidden);
      if (!anyOpen) document.body.classList.remove('modal-open');
    }, MODAL_CLOSE_MS);
  }

  // ---------- 添加 / 编辑弹窗 ----------
  function updateProgressFormUI() {
    const type = els.progressTypeInput.value;
    els.progressTotalInput.disabled = type === 'percent';
    els.progressTotalInput.placeholder = type === 'percent' ? '—' : (type === 'page' ? '如 200' : '如 20');
    els.progressValueInput.placeholder = type === 'percent' ? '如 45' : (type === 'page' ? '如 90' : '如 12');
    els.progressUnitRow.hidden = type !== 'custom';
  }

  function renderSeriesOptionsInto(selectEl, selectedId) {
    selectEl.innerHTML = '<option value="">不属于系列</option>' + series.map(s =>
      '<option value="' + escapeHtml(s.id) + '"' + (selectedId === s.id ? ' selected' : '') + '>' +
      escapeHtml(s.name) + '</option>'
    ).join('') + '<option value="__new__">＋ 新建系列…</option>';
  }

  function openModal(book) {
    editingBookId = book ? book.id : null;
    els.modalTitle.textContent = book ? '编辑书籍' : '添加书籍';
    els.titleInput.value = book ? (book.title || '') : '';
    els.authorInput.value = book ? (book.author || '') : '';
    els.publisherInput.value = book ? (book.publisher || '') : '';
    els.purchaseDateInput.value = book ? (book.purchaseDate || '') : '';
    els.typeInput.value = book && book.type === 'ebook' ? 'ebook' : 'physical';
    els.statusInput.value = book && book.status ? book.status : 'unread';
    els.notesInput.value = book ? (book.notes || '') : '';
    const p = book ? book.progress : null;
    els.progressTypeInput.value = p ? p.type : 'percent';
    els.progressValueInput.value = p ? p.value : '';
    els.progressTotalInput.value = p && p.total != null ? p.total : '';
    els.progressUnitInput.value = p && p.unit ? p.unit : '';
    updateProgressFormUI();
    renderSeriesOptionsInto(els.seriesSelectInput, book ? book.seriesId : null);
    els.newSeriesInput.hidden = true;
    els.newSeriesInput.value = '';
    modalCover = book ? (book.cover || null) : null;
    modalRating = book ? (Number(book.rating) || 0) : 0;
    modalTags = book ? (book.tags || []).slice() : [];
    updateCoverPreview();
    renderModalStars();
    renderModalTags();
    renderTagSuggest();
    els.coverInput.value = '';
    els.bookModal.hidden = false;
    document.body.classList.add('modal-open');
    els.titleInput.focus();
  }

  function closeModal() {
    animateCloseOverlay(els.bookModal);
    editingBookId = null;
    if (modalPreviewEntry) {
      URL.revokeObjectURL(modalPreviewEntry.src);
      modalPreviewEntry = null;
    }
  }

  // 弹窗内封面预览地址：Blob 用临时 objectURL（按身份缓存，换图自动重建）
  let modalPreviewEntry = null;
  function modalCoverSrc() {
    if (!modalCover) return null;
    if (typeof modalCover === 'string') return modalCover;
    if (!modalPreviewEntry || modalPreviewEntry.blob !== modalCover) {
      if (modalPreviewEntry) URL.revokeObjectURL(modalPreviewEntry.src);
      modalPreviewEntry = { src: URL.createObjectURL(modalCover), blob: modalCover };
    }
    return modalPreviewEntry.src;
  }

  function updateCoverPreview() {
    if (modalCover) {
      els.coverPreview.innerHTML = '<img src="' + escapeHtml(modalCoverSrc()) + '" alt="封面预览">';
      els.removeCoverBtn.hidden = false;
    } else {
      els.coverPreview.innerHTML =
        '<div class="cover-placeholder-box"><span class="cover-icon">🖼️</span><span>暂无封面</span></div>';
      els.removeCoverBtn.hidden = true;
    }
  }

  function renderModalStars() {
    els.starRating.querySelectorAll('.star-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.dataset.value) <= modalRating);
    });
  }

  // ----- 标签输入组件 -----
  function renderModalTags() {
    els.tagChips.innerHTML = modalTags.map(t =>
      '<span class="tag-chip tagc-' + tagColor(t) + '">' + escapeHtml(t) +
      '<button type="button" class="tag-dot" data-tag="' + escapeHtml(t) + '" title="换个颜色" aria-label="更换标签颜色"></button>' +
      '<button type="button" class="tag-rename" data-tag="' + escapeHtml(t) + '" title="重命名标签" aria-label="重命名标签">✎</button>' +
      '<button type="button" class="tag-remove" data-tag="' + escapeHtml(t) + '" aria-label="移除标签">×</button></span>'
    ).join('');
  }

  function renderTagSuggest() {
    const all = getAllTags().filter(t => modalTags.indexOf(t) < 0);
    els.tagSuggest.hidden = all.length === 0;
    els.tagSuggest.innerHTML = all.slice(0, 8).map(t =>
      '<button type="button" class="tag-suggest-item" data-tag="' + escapeHtml(t) + '">' +
      '<span class="tag-dot tagc-' + tagColor(t) + '"></span> ' + escapeHtml(t) + '</button>'
    ).join('');
  }

  function addModalTag(raw) {
    const t = String(raw || '').trim().replace(/^#+/, '').slice(0, MAX_TAG_LEN);
    if (!t) return;
    if (modalTags.indexOf(t) >= 0) { showToast('标签已存在'); return; }
    if (modalTags.length >= MAX_TAGS_PER_BOOK) { showToast('最多添加 ' + MAX_TAGS_PER_BOOK + ' 个标签'); return; }
    modalTags.push(t);
    renderModalTags();
    renderTagSuggest();
  }

  // 标签重命名：所有书籍 / 颜色 / 视图 / 当前筛选同步
  function openTagRenameModal(oldName) {
    openConfirm({
      title: '重命名标签',
      text: '将把所有书籍中的「' + oldName + '」重命名，标签颜色与视图设置一并保留。',
      input: { value: oldName, placeholder: '新的标签名称' },
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: '重命名', value: 'rename', kind: 'primary' }
      ],
      onConfirm: function (v) {
        if (v !== 'rename') return;
        const name = els.confirmInput.value.trim().replace(/^#+/, '').slice(0, MAX_TAG_LEN);
        if (!name) { showToast('标签名称不能为空'); return; }
        if (name === oldName) { showToast('名称未变化'); return; }
        if (getAllTags().indexOf(name) >= 0 || modalTags.indexOf(name) >= 0) {
          showToast('标签「' + name + '」已存在'); return;
        }
        renameTagEverywhere(oldName, name);
        saveBooks();
        renderModalTags();
        renderTagSuggest();
        render();
        showToast('已重命名为「' + name + '」');
      }
    });
  }

  function handleFormSubmit(e) {
    e.preventDefault();
    const title = els.titleInput.value.trim();
    if (!title) {
      showToast('请填写书名');
      els.titleInput.focus();
      return;
    }

    const progress = buildProgressFromInputs(
      els.progressTypeInput, els.progressValueInput, els.progressTotalInput, els.progressUnitInput);

    // 系列归属：可选现有系列或新建
    let seriesId = null;
    const selVal = els.seriesSelectInput.value;
    if (selVal === '__new__') {
      const nm = els.newSeriesInput.value.trim().slice(0, 40);
      if (nm) {
        const s = { id: uid(), name: nm, desc: '', createdAt: Date.now() };
        series.push(s);
        saveSeries();
        seriesId = s.id;
      } else {
        seriesId = editingBookId ? (books.find(b => b.id === editingBookId) || {}).seriesId || null : null;
      }
    } else {
      seriesId = selVal || null;
    }

    const data = {
      title: title,
      author: els.authorInput.value.trim(),
      publisher: els.publisherInput.value.trim(),
      purchaseDate: els.purchaseDateInput.value,
      type: els.typeInput.value,
      status: els.statusInput.value,
      rating: modalRating,
      notes: els.notesInput.value.trim(),
      cover: modalCover,
      tags: modalTags.slice(),
      progress: progress,
      seriesId: seriesId
    };

    let target;
    if (editingBookId) {
      const idx = books.findIndex(b => b.id === editingBookId);
      if (idx < 0) return;
      const prev = books[idx];
      const prevProgress = prev.progress;
      books[idx] = Object.assign({}, books[idx], data);
      target = books[idx];
      applyStatusTransition(target, data.status, prev.status);
      recordProgressChange(target, prevProgress, target.progress);
    } else {
      target = Object.assign({ id: uid(), createdAt: Date.now() }, data);
      applyStatusTransition(target, data.status, null);
      recordProgressChange(target, null, target.progress);
      books.push(target);
    }

    saveBooks();
    render();
    const wasEditing = !!editingBookId; // closeModal 会清空该标记，先取
    closeModal();
    showToast(wasEditing ? '已保存修改' : '已添加《' + title + '》');
  }

  // ---------- 详情弹窗 ----------
  function setMarkdownMode(mode) {
    const preview = mode === 'preview';
    els.mdPreview.hidden = !preview;
    els.detailNotesInput.hidden = preview;
    els.mdEditTab.classList.toggle('active', !preview);
    els.mdPreviewTab.classList.toggle('active', preview);
    if (preview) els.mdPreview.innerHTML = renderMarkdown(els.detailNotesInput.value);
  }

  function updateDetailProgressUI() {
    const type = els.detailProgressType.value;
    els.detailProgressTotal.disabled = type === 'percent';
    els.detailProgressUnit.hidden = type !== 'custom';
    const p = buildProgressFromInputs(
      els.detailProgressType, els.detailProgressValue, els.detailProgressTotal, els.detailProgressUnit);
    const pct = progressPercentOf(p);
    els.detailProgressPct.textContent = pct != null ? '· ' + pct + '%' : '';
  }

  function renderHistoryList(book) {
    const nodes = (book.history || []).slice().sort((a, b) => (b.time || 0) - (a.time || 0)); // 新的在前
    if (!nodes.length) {
      els.historyBlock.hidden = true;
      els.historyList.innerHTML = '';
      return;
    }
    els.historyBlock.hidden = false;
    els.historyList.innerHTML = nodes.map(n => {
      const p = n.progress;
      let label;
      if (!p) label = '—';
      else if (p.type === 'percent') label = p.value + '%';
      else if (p.type === 'page' && p.total) label = '读到 ' + p.value + ' / ' + p.total + ' 页';
      else label = (p.value || 0) + (p.unit || '页');
      return '<div class="history-item"><span><span class="history-dot">•</span>' +
             escapeHtml(label) + '</span>' +
             '<span>' + escapeHtml(timeToDateStr(n.time) || '') + '</span></div>';
    }).join('');
  }

  function prefersReducedMotion() {
    return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  // 落地后清掉飞行层和行内变换。保留 is-from-cover，免得遮罩的淡入再播一遍。
  function endDetailFlight() {
    const flight = detailFlight;
    if (!flight) return;
    detailFlight = null;
    if (flight.hero && flight.hero.parentNode) flight.hero.remove();
    if (els.detailCover) els.detailCover.style.opacity = '';
    const sheet = els.detailModal.querySelector('.scroll-sheet');
    if (sheet) {
      sheet.style.transformOrigin = '';
      sheet.style.transform = '';
      sheet.style.clipPath = '';
    }
    flight.anims.forEach(function (anim) {
      try { anim.cancel(); } catch (err) { /* 动画已经结束 */ }
    });
  }

  // 合上或重新打开前调用：连同「从封面展开」的遮罩状态一起拆掉。
  function stopDetailFlight() {
    endDetailFlight();
    els.detailModal.classList.remove('is-from-cover');
  }

  // 从当前选中、已经转到正面的那本封面展开详情。画廊等没有这本书封面时返回 false。
  function playCoverToDetail(id) {
    if (layoutMode !== 'shelf' || !els.shelfStage) return false;
    const bookEl = els.shelfStage.querySelector('.spine-book.is-selected');
    if (!bookEl || bookEl.dataset.id !== id) return false;
    const sourceEl = bookEl.querySelector('.spine-front');
    const sheet = els.detailModal.querySelector('.scroll-sheet');
    const coverEl = els.detailCover;
    if (!sourceEl || !sheet || !coverEl) return false;

    // 先去掉滚动条再量位置，避免封面和动画起点差一截。
    document.body.classList.add('modal-open');
    void document.body.offsetWidth;
    const from = sourceEl.getBoundingClientRect();
    if (from.width < 8 || from.height < 8) return false;

    els.detailModal.classList.remove('is-opening');
    els.detailModal.classList.add('is-from-cover');
    coverEl.style.opacity = '0';
    els.detailModal.hidden = false;

    const sheetRect = sheet.getBoundingClientRect();
    const coverRect = coverEl.getBoundingClientRect();
    if (coverRect.width < 8 || coverRect.height < 8 || sheetRect.width < 8) {
      coverEl.style.opacity = '';
      return true;
    }

    const dx = (from.left + from.width / 2) - (coverRect.left + coverRect.width / 2);
    const dy = (from.top + from.height / 2) - (coverRect.top + coverRect.height / 2);
    const sx = from.width / coverRect.width;
    const sy = from.height / coverRect.height;
    const originX = (coverRect.left + coverRect.width / 2) - sheetRect.left;
    const originY = (coverRect.top + coverRect.height / 2) - sheetRect.top;
    const insetTop = Math.max(0, coverRect.top - sheetRect.top);
    const insetRight = Math.max(0, sheetRect.right - coverRect.right);
    const insetBottom = Math.max(0, sheetRect.bottom - coverRect.bottom);
    const insetLeft = Math.max(0, coverRect.left - sheetRect.left);
    const clipFrom = 'inset(' + insetTop + 'px ' + insetRight + 'px ' + insetBottom + 'px ' + insetLeft + 'px)';

    // 先把纸面收到这本书的封面框里，再交给动画展开，避免第一帧闪出整页。
    sheet.style.transformOrigin = originX + 'px ' + originY + 'px';
    sheet.style.transform = 'translate(' + dx + 'px, ' + dy + 'px) scale(' + sx + ', ' + sy + ')';
    sheet.style.clipPath = clipFrom;

    // 副本按书架封面的真实尺寸排字，第一帧才能和原封面重合，而不是先被详情封面的尺寸挤过一次。
    const hero = sourceEl.cloneNode(true);
    hero.classList.add('cover-flight');
    hero.setAttribute('aria-hidden', 'true');
    hero.style.setProperty('--turn', '1');
    hero.style.position = 'fixed';
    hero.style.left = from.left + 'px';
    hero.style.top = from.top + 'px';
    hero.style.width = from.width + 'px';
    hero.style.height = from.height + 'px';
    hero.style.right = 'auto';
    hero.style.bottom = 'auto';
    hero.style.minWidth = '0';
    hero.style.maxWidth = 'none';
    hero.style.margin = '0';
    hero.style.zIndex = '160';
    hero.style.pointerEvents = 'none';
    hero.style.visibility = 'visible';
    hero.style.transformOrigin = 'top left';
    hero.style.transform = 'none';
    const endShift = 'translate(' + (coverRect.left - from.left) + 'px, ' +
      (coverRect.top - from.top) + 'px) scale(' + (coverRect.width / from.width) + ', ' +
      (coverRect.height / from.height) + ')';
    document.body.appendChild(hero);

    const duration = 860;
    const easing = 'cubic-bezier(0.25, 0.1, 0.25, 1)';
    // 文字等纸面张开后再出现，避免裁切边把字切成半个。关键帧写到 offset 1，结束时不会弹回。
    const lateFade = [
      { opacity: 0, offset: 0 },
      { opacity: 0, offset: 0.46 },
      { opacity: 1, offset: 0.68 },
      { opacity: 1, offset: 1 }
    ];
    let anims = [];
    try {
      const sheetAnim = sheet.animate([
        {
          transform: 'translate(' + dx + 'px, ' + dy + 'px) scale(' + sx + ', ' + sy + ')',
          clipPath: clipFrom,
          offset: 0
        },
        {
          clipPath: 'inset(0px 0px 0px 0px)',
          offset: 0.46
        },
        {
          transform: 'translate(0px, 0px) scale(1, 1)',
          clipPath: 'inset(0px 0px 0px 0px)',
          offset: 1
        }
      ], { duration: duration, easing: easing, fill: 'both' });
      // 封面副本跟着详情页右侧封面走，最后再换成详情里的横排封面。
      const heroMove = hero.animate([
        { transform: 'translate(0px, 0px) scale(1, 1)' },
        { transform: endShift }
      ], { duration: duration, easing: easing, fill: 'both' });
      const heroFade = hero.animate([
        { opacity: 1, offset: 0 },
        { opacity: 1, offset: 0.92 },
        { opacity: 0, offset: 1 }
      ], { duration: duration, easing: easing, fill: 'both' });
      const coverFade = coverEl.animate([
        { opacity: 0, offset: 0 },
        { opacity: 0, offset: 0.92 },
        { opacity: 1, offset: 1 }
      ], { duration: duration, easing: easing, fill: 'both' });
      anims = [sheetAnim, heroMove, heroFade, coverFade];
      sheet.querySelectorAll('.scroll-toolbar, .detail-main, .detail-form, .scroll-rod').forEach(function (part) {
        anims.push(part.animate(lateFade, { duration: duration, easing: easing, fill: 'both' }));
      });
    } catch (err) {
      hero.remove();
      coverEl.style.opacity = '';
      sheet.style.transform = '';
      sheet.style.clipPath = '';
      sheet.style.transformOrigin = '';
      return true;
    }

    const token = {};
    detailFlight = { token: token, anims: anims, hero: hero };
    Promise.all(anims.map(function (anim) { return anim.finished; })).then(function () {
      if (!detailFlight || detailFlight.token !== token) return;
      endDetailFlight();
    }).catch(function () { /* 中途合上时 finished 会被取消 */ });
    return true;
  }

  function openDetail(id) {
    // 快照当前筛选/排序后的列表顺序，供上一本 / 下一本导航
    detailListIds = getFilteredBooks().map(b => b.id);
    const book = books.find(b => b.id === id);
    if (!book) return;
    detailBookId = id;
    els.detailTitle.textContent = book.title || '未命名';

    const tone = coverTone(book.title || '');
    const cover = book.cover
      ? '<img src="' + escapeHtml(coverSrcOf(book)) + '" alt="' + escapeHtml(book.title) + ' 封面">'
      : '<div class="scroll-cover-plain" style="background:' + tone.face + ';color:' + tone.ink + '">' +
          '<span>' + escapeHtml(book.title || '未命名') + '</span>' +
          '<small>' + escapeHtml(book.author || '佚名') + '</small></div>';

    const s = book.seriesId ? getSeries(book.seriesId) : null;
    const tagsText = (book.tags || []).length ? (book.tags || []).join(' · ') : '无';
    const notesText = String(book.notes || '').trim() || '暂无简介';
    function metaItem(label, text) {
      return '<div class="meta-item"><span class="meta-k">' + escapeHtml(label) +
        '</span><span class="meta-v">' + escapeHtml(text) + '</span></div>';
    }
    const extraBits = [];
    if (book.purchaseDate) extraBits.push('购于 ' + book.purchaseDate);
    if (book.startDate) extraBits.push('开读 ' + book.startDate);
    if (book.finishDate) extraBits.push('读完 ' + book.finishDate);
    if ((book.rating || 0) >= 1) extraBits.push(book.rating + ' 星');

    els.detailBody.innerHTML =
      '<div class="meta-grid">' +
        metaItem('作者', book.author || '佚名') +
        metaItem('出版', book.publisher || '未填写') +
        metaItem('标签', tagsText) +
        metaItem('放入日期', formatAddedDate(book)) +
        metaItem('阅读状态', STATUS_LABELS[book.status] || '未读') +
        metaItem('进度', progressLabel(book)) +
      '</div>' +
      '<p class="meta-blurb"><span class="meta-k">简介</span><span class="meta-v">' +
        escapeHtml(notesText) + '</span></p>';
    els.detailCover.innerHTML = cover;

    const extraLine = [TYPE_LABELS[book.type] || ''];
    if (s) extraLine.push('系列 ' + s.name);
    extraLine.push.apply(extraLine, extraBits);
    els.detailExtra.textContent = extraLine.filter(Boolean).join('  ·  ');
    els.detailExtra.hidden = !els.detailExtra.textContent;

    // 封面加载失败时降级为占位封面
    const dimg = els.detailCover.querySelector('img');
    if (dimg) {
      dimg.addEventListener('error', () => {
        els.detailCover.innerHTML = coverPlaceholderHtml(book, 'detail-cover-placeholder');
      }, { once: true });
    }

    const p = book.progress;
    els.detailStatusSelect.value = book.status;
    els.detailProgressType.value = p ? p.type : 'percent';
    els.detailProgressValue.value = p ? p.value : '';
    els.detailProgressTotal.value = p && p.total != null ? p.total : '';
    els.detailProgressUnit.value = p && p.unit ? p.unit : '';
    updateDetailProgressUI();
    renderHistoryList(book);
    els.detailNotesInput.value = book.notes || '';
    setMarkdownMode('edit');
    updateDetailNav();
    // 已经打开时只换内容。上一本 / 下一本不要再从书架封面飞一次，也不要重新横向拉开。
    if (!els.detailModal.hidden) return;
    if (!prefersReducedMotion() && playCoverToDetail(id)) return;
    els.detailModal.classList.remove('is-opening', 'is-from-cover');
    void els.detailModal.offsetWidth;
    els.detailModal.classList.add('is-opening');
    els.detailModal.hidden = false;
    document.body.classList.add('modal-open');
  }

  function updateDetailNav() {
    const i = detailListIds.indexOf(detailBookId);
    els.detailPrevBtn.disabled = i <= 0;
    els.detailNextBtn.disabled = i < 0 || i >= detailListIds.length - 1;
  }

  function navigateDetail(dir) {
    const i = detailListIds.indexOf(detailBookId);
    const nextId = detailListIds[i + dir];
    if (nextId == null) return;
    openDetail(nextId); // 重绘详情内容，不关闭弹窗；并刷新快照与导航状态
  }

  function closeDetail() {
    stopDetailFlight();
    animateCloseOverlay(els.detailModal);
    detailBookId = null;
  }

  // ---------- 批量操作 ----------
  function setBatchMode(on) {
    batchMode = on;
    if (!on) selectedIds.clear();
    document.body.classList.toggle('batch-mode', on);
    els.batchToggleBtn.classList.toggle('active', on);
    els.batchToggleBtn.setAttribute('aria-pressed', String(on));
    render();
    updateBatchBar();
  }

  function updateBatchBar() {
    const show = batchMode && selectedIds.size > 0;
    els.batchBar.hidden = !show;
    els.batchCount.textContent = '已选 ' + selectedIds.size + ' 本';
  }

  function applyBatchStatus(status) {
    let changed = 0;
    books.forEach(b => {
      if (!selectedIds.has(b.id)) return;
      const prevProgress = b.progress;
      applyStatusTransition(b, status, b.status);
      recordProgressChange(b, prevProgress, b.progress);
      changed++;
    });
    saveBooks();
    render();
    showToast('已将 ' + changed + ' 本书设为' + STATUS_LABELS[status]);
  }

  function openBatchTagModal(mode) {
    const n = selectedIds.size;
    if (!n) return;
    openConfirm({
      title: mode === 'add' ? '批量添加标签' : '批量移除标签',
      text: '将对选中的 ' + n + ' 本书' + (mode === 'add' ? '添加' : '移除') + '指定标签。',
      input: { placeholder: '标签名称' },
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: mode === 'add' ? '添加' : '移除', value: mode, kind: 'primary' }
      ],
      onConfirm: function (v) {
        if (v !== mode) return;
        const tag = els.confirmInput.value.trim().replace(/^#+/, '').slice(0, MAX_TAG_LEN);
        if (!tag) { showToast('请输入标签名称'); return; }
        let changed = 0;
        books.forEach(b => {
          if (!selectedIds.has(b.id)) return;
          const tags = b.tags || [];
          if (mode === 'add') {
            if (tags.indexOf(tag) < 0 && tags.length < MAX_TAGS_PER_BOOK) {
              b.tags = tags.concat([tag]);
              changed++;
            }
          } else if (tags.indexOf(tag) >= 0) {
            b.tags = tags.filter(t => t !== tag);
            changed++;
          }
        });
        saveBooks();
        render();
        showToast(changed ? '已更新 ' + changed + ' 本书的标签' : '没有书籍需要更新');
      }
    });
  }

  function openBatchDeleteConfirm() {
    const n = selectedIds.size;
    if (!n) return;
    openConfirm({
      title: '批量删除',
      text: '确定删除选中的 ' + n + ' 本书吗？删除后无法恢复。',
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: '删除', value: 'delete', kind: 'danger' }
      ],
      onConfirm: function (v) {
        if (v !== 'delete') return;
        books = books.filter(b => !selectedIds.has(b.id));
        selectedIds.clear();
        saveBooks();
        render();
        updateBatchBar();
        showToast('已删除 ' + n + ' 本书');
      }
    });
  }

  // ---------- 卡片排序（上移 / 下移，order 字段持久化） ----------
  function moveCard(id, dir) {
    const list = getFilteredBooks(); // 当前视图内的相邻关系
    const idx = list.findIndex(b => b.id === id);
    const j = idx + dir;
    if (idx < 0 || j < 0 || j >= list.length) return;
    const a = list[idx], b = list[j];
    const tmp = a.order;
    a.order = b.order;
    b.order = tmp;
    if (a.order === b.order) a.order = b.order - dir; // 相邻同值兜底
    saveBooks();
    render();
  }

  // ---------- 导入 / 导出事件 ----------
  els.importInput.addEventListener('change', () => {
    const file = els.importInput.files && els.importInput.files[0];
    els.importInput.value = ''; // 允许重复选择同一文件
    if (!file) return;
    const reader = new FileReader();
    reader.onerror = () => showToast('读取文件失败，原数据未改动');
    reader.onload = () => importFromText(reader.result);
    reader.readAsText(file);
  });

  // ---------- 事件绑定 ----------
  // 类型/状态筛选
  els.filterPills.addEventListener('click', e => {
    const pill = e.target.closest('.pill');
    if (!pill) return;
    currentFilter = pill.dataset.filter;
    els.filterPills.querySelectorAll('.pill').forEach(p => {
      p.classList.toggle('active', p === pill);
    });
    if (activeViewName) { activeViewName = null; renderViewSelect(); }
    render();
  });

  // 标签筛选
  els.tagFilters.addEventListener('click', e => {
    const pill = e.target.closest('.pill-tag');
    if (!pill) return;
    activeTag = activeTag === pill.dataset.tag ? null : pill.dataset.tag;
    if (activeViewName) { activeViewName = null; renderViewSelect(); }
    render();
  });

  // 评分筛选
  els.ratingSelect.addEventListener('change', () => {
    currentRating = els.ratingSelect.value;
    if (activeViewName) { activeViewName = null; renderViewSelect(); }
    render();
  });

  // 排序
  els.sortSelect.addEventListener('change', () => {
    currentSort = SORT_KEYS.indexOf(els.sortSelect.value) >= 0 ? els.sortSelect.value : 'default';
    if (activeViewName) { activeViewName = null; renderViewSelect(); }
    render();
  });

  // 系列筛选
  els.seriesSelect.addEventListener('change', () => {
    activeSeriesId = els.seriesSelect.value || null;
    if (activeViewName) { activeViewName = null; renderViewSelect(); }
    render();
  });
  els.seriesInfoBtn.addEventListener('click', openSeriesDetail);

  // 自定义视图
  els.viewSelect.addEventListener('change', () => {
    const view = views.find(v => v.name === els.viewSelect.value);
    if (view) applyView(view);
  });
  els.viewSaveBtn.addEventListener('click', () => {
    openConfirm({
      title: '保存自定义视图',
      text: '将把当前筛选与排序（' + describeCurrentFilter() + '）保存为命名视图，可随时从下拉框一键应用。',
      input: { value: describeCurrentFilter(), placeholder: '视图名称，如：技术书未读' },
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: '保存', value: 'save', kind: 'primary' }
      ],
      onConfirm: function (v) {
        if (v !== 'save') return;
        const name = els.confirmInput.value.trim().slice(0, 20);
        if (!name) { showToast('请输入视图名称'); return; }
        views = views.filter(x => x.name !== name);
        views.push({
          name: name, filter: currentFilter, tag: activeTag,
          series: activeSeriesId, rating: currentRating, sort: currentSort,
          initial: activeInitial
        });
        saveSetting('views', views);
        activeViewName = name;
        renderViewSelect();
        showToast('视图「' + name + '」已保存');
      }
    });
  });
  els.viewDeleteBtn.addEventListener('click', () => {
    if (!activeViewName) {
      showToast('请先在下拉框中选择要删除的视图');
      return;
    }
    const name = activeViewName;
    openConfirm({
      title: '删除视图',
      text: '确定删除视图「' + name + '」吗？',
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: '删除', value: 'delete', kind: 'danger' }
      ],
      onConfirm: function (v) {
        if (v !== 'delete') return;
        views = views.filter(x => x.name !== name);
        saveSetting('views', views);
        activeViewName = null;
        renderViewSelect();
        showToast('视图已删除');
      }
    });
  });

  // 搜索（空格分隔多关键词，全部匹配）
  els.searchInput.addEventListener('input', () => {
    searchQuery = els.searchInput.value;
    searchTokens = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    render();
  });

  // 卡片：批量模式点选；否则按钮编辑/删除/排序，点其他区域打开详情
  els.grid.addEventListener('click', e => {
    const btn = e.target.closest('[data-action]');
    if (btn) {
      const card = btn.closest('.card');
      const id = card && card.dataset.id;
      if (!id) return;
      if (btn.dataset.action === 'edit') {
        const book = books.find(b => b.id === id);
        if (book) openModal(book);
      } else if (btn.dataset.action === 'delete') {
        openDeleteConfirm(id);
      } else if (btn.dataset.action === 'up' || btn.dataset.action === 'down') {
        moveCard(id, btn.dataset.action === 'up' ? -1 : 1);
      }
      return;
    }
    const card = e.target.closest('.card');
    if (!card || !card.dataset.id) return;
    if (batchMode) {
      const id = card.dataset.id;
      if (selectedIds.has(id)) selectedIds.delete(id);
      else selectedIds.add(id);
      card.classList.toggle('selected', selectedIds.has(id));
      updateBatchBar();
      return;
    }
    openDetail(card.dataset.id);
  });

  // 卡片键盘导航：聚焦时 ↑/↓ 在卡片间移动，Enter 打开详情（批量模式为切换选中）
  els.grid.addEventListener('keydown', e => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown' && e.key !== 'Enter') return;
    const card = e.target.closest ? e.target.closest('.card') : null;
    if (!card || !card.dataset.id) return;
    e.preventDefault(); // 焦点在卡片上时接管上下键，避免页面滚动
    if (e.key === 'Enter') {
      if (batchMode) card.click();
      else openDetail(card.dataset.id);
      return;
    }
    const cards = [...els.grid.querySelectorAll('.card')];
    const i = cards.indexOf(card);
    const j = e.key === 'ArrowUp' ? i - 1 : i + 1;
    if (j < 0 || j >= cards.length) return;
    cards[j].focus();
  });

  // 作者首字母：点「全部」清除，点字母只留该字母。书架和画廊读的是同一份结果。
  els.letterBar.addEventListener('click', e => {
    const btn = e.target.closest('[data-initial]');
    if (!btn) return;
    activeInitial = btn.dataset.initial || null;
    if (activeViewName) { activeViewName = null; renderViewSelect(); }
    render();
  });

  function setLayout(mode) {
    layoutMode = mode === 'gallery' ? 'gallery' : 'shelf';
    render();
  }
  els.layoutShelfBtn.addEventListener('click', () => setLayout('shelf'));
  els.layoutGalleryBtn.addEventListener('click', () => setLayout('gallery'));
  els.loadSamplesBtn.addEventListener('click', () => {
    const n = loadSampleBooks();
    if (n > 0) {
      meta.spineSamplesLoaded = true;
      saveSetting('meta', meta);
      render();
    }
  });

  function moveShelf(dir) {
    const list = getFilteredBooks();
    if (!list.length) return;
    let i = list.findIndex(b => b.id === shelfFocusId);
    if (i < 0) i = 0;
    const j = i + dir;
    if (j < 0 || j >= list.length) return;
    shelfFocusId = list[j].id;
    updateShelfSelection();
    const sel = els.shelfStage.querySelector('.spine-book.is-selected');
    if (sel) sel.focus();
  }

  // 在书脊上按住左键左右拖，按距离换选中的书。拖动不当成点击，避免松手时把书打开。
  const SHELF_DRAG_THRESHOLD = 8;
  const SHELF_DRAG_STEP = 46;
  let shelfDrag = null;
  let shelfSuppressClick = false;

  function endShelfDrag(e) {
    if (!shelfDrag || (e && e.pointerId !== shelfDrag.pointerId)) return;
    const moved = shelfDrag.moved;
    shelfDrag = null;
    els.shelfStage.classList.remove('is-dragging');
    if (moved) {
      shelfSuppressClick = true;
      // 点击事件紧跟在 pointerup 之后；若没产生点击，下一拍清掉，避免误伤下一次操作
      setTimeout(() => { shelfSuppressClick = false; }, 0);
      updateShelfSelection();
    }
  }

  function onShelfPointerMove(e) {
    if (!shelfDrag || e.pointerId !== shelfDrag.pointerId) return;
    const dx = e.clientX - shelfDrag.startX;
    if (!shelfDrag.moved) {
      if (Math.abs(dx) < SHELF_DRAG_THRESHOLD) return;
      shelfDrag.moved = true;
      els.shelfStage.classList.add('is-dragging');
    }
    const list = getFilteredBooks();
    if (!list.length) return;
    const steps = Math.round(dx / SHELF_DRAG_STEP);
    const index = Math.max(0, Math.min(list.length - 1, shelfDrag.startIndex + steps));
    if (list[index].id === shelfFocusId) return;
    shelfFocusId = list[index].id;
    updateShelfSelection({ scroll: false });
  }

  function onShelfPointerUp(e) {
    window.removeEventListener('pointermove', onShelfPointerMove);
    window.removeEventListener('pointerup', onShelfPointerUp);
    window.removeEventListener('pointercancel', onShelfPointerUp);
    endShelfDrag(e);
  }

  // 不在书架上做指针捕获，否则松手时的点击目标会变成整块书架，点封面就打不开了。
  els.shelfStage.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    if (els.shelfStage.hidden) return;
    if (e.target.closest('[data-shelf-action], .shelf-nav-row, .shelf-caption, .shelf-hint')) return;
    if (!e.target.closest('.shelf-row')) return;
    if (shelfDrag) return;
    const list = getFilteredBooks();
    const startIndex = Math.max(0, list.findIndex(b => b.id === shelfFocusId));
    shelfDrag = { pointerId: e.pointerId, startX: e.clientX, startIndex: startIndex, moved: false };
    window.addEventListener('pointermove', onShelfPointerMove);
    window.addEventListener('pointerup', onShelfPointerUp);
    window.addEventListener('pointercancel', onShelfPointerUp);
  });

  els.shelfStage.addEventListener('click', e => {
    if (shelfSuppressClick) {
      shelfSuppressClick = false;
      e.preventDefault();
      return;
    }
    const actionBtn = e.target.closest('[data-shelf-action]');
    if (actionBtn) {
      const action = actionBtn.dataset.shelfAction;
      if (action === 'prev') moveShelf(-1);
      else if (action === 'next') moveShelf(1);
      else if (action === 'open' && shelfFocusId) openDetail(shelfFocusId);
      else if (action === 'edit' && shelfFocusId) {
        const book = books.find(b => b.id === shelfFocusId);
        if (book) openModal(book);
      } else if (action === 'delete' && shelfFocusId) openDeleteConfirm(shelfFocusId);
      return;
    }
    const spine = e.target.closest('.spine-book');
    if (!spine || !spine.dataset.id) return;
    const id = spine.dataset.id;
    if (batchMode) {
      if (selectedIds.has(id)) selectedIds.delete(id);
      else selectedIds.add(id);
      shelfFocusId = id;
      els.shelfStage.dataset.sig = ''; // 勾选标记要重画
      render();
      return;
    }
    if (shelfFocusId === id) openDetail(id);
    else {
      shelfFocusId = id;
      updateShelfSelection();
    }
  });

  // 空状态里的“添加第一本书” / “加载示例”
  els.emptyState.addEventListener('click', e => {
    if (e.target.closest('#emptyAddBtn')) openModal();
    else if (e.target.closest('#emptySampleBtn')) els.loadSamplesBtn.click();
  });

  // 弹窗开关
  els.addBookBtn.addEventListener('click', () => openModal());
  els.modalCloseBtn.addEventListener('click', closeModal);
  els.cancelBtn.addEventListener('click', closeModal);
  els.bookForm.addEventListener('submit', handleFormSubmit);
  els.progressTypeInput.addEventListener('change', updateProgressFormUI);
  els.seriesSelectInput.addEventListener('change', () => {
    const isNew = els.seriesSelectInput.value === '__new__';
    els.newSeriesInput.hidden = !isNew;
    if (isNew) els.newSeriesInput.focus();
  });

  // 详情弹窗
  els.detailCloseBtn.addEventListener('click', closeDetail);
  els.detailPrevBtn.addEventListener('click', () => navigateDetail(-1));
  els.detailNextBtn.addEventListener('click', () => navigateDetail(1));
  els.detailEditBtn.addEventListener('click', () => {
    const book = books.find(b => b.id === detailBookId);
    closeDetail();
    if (book) openModal(book);
  });
  els.detailSaveNotesBtn.addEventListener('click', () => {
    const book = books.find(b => b.id === detailBookId);
    if (!book) return;
    const prevProgress = book.progress;
    book.notes = els.detailNotesInput.value.trim();
    book.progress = buildProgressFromInputs(
      els.detailProgressType, els.detailProgressValue, els.detailProgressTotal, els.detailProgressUnit);
    applyStatusTransition(book, els.detailStatusSelect.value, book.status);
    recordProgressChange(book, prevProgress, book.progress);
    saveBooks();
    // 状态联动可能改写了进度（如改为已读自动拉满），回填编辑器显示
    els.detailProgressValue.value = book.progress ? book.progress.value : '';
    els.detailProgressTotal.value = book.progress && book.progress.total != null ? book.progress.total : '';
    updateDetailProgressUI();
    renderHistoryList(book);
    render();
    showToast('已保存');
  });
  els.detailStatusSelect.addEventListener('change', updateDetailProgressUI);
  [els.detailProgressType, els.detailProgressValue, els.detailProgressTotal].forEach(el => {
    el.addEventListener('input', updateDetailProgressUI);
    el.addEventListener('change', updateDetailProgressUI);
  });

  // Markdown 编辑 / 预览切换
  els.mdEditTab.addEventListener('click', () => setMarkdownMode('edit'));
  els.mdPreviewTab.addEventListener('click', () => setMarkdownMode('preview'));

  // 统计弹窗
  els.statsBtn.addEventListener('click', openStats);
  els.statsCloseBtn.addEventListener('click', closeStats);
  els.goalSaveBtn.addEventListener('click', () => {
    const target = clampInt(els.goalInput.value, 0, 10000) || 0;
    goal = { year: new Date().getFullYear(), target: target };
    saveSetting('goal', goal);
    renderStats();
    showToast(target > 0 ? '已设定今年目标 ' + target + ' 本' : '已清除年度目标');
  });

  // 系列详情弹窗
  els.seriesModalCloseBtn.addEventListener('click', closeSeriesModal);
  els.seriesSortSelect.addEventListener('change', renderSeriesDetailBooks);
  els.seriesSaveBtn.addEventListener('click', () => {
    const s = getSeries(activeSeriesId);
    if (!s) return;
    const name = els.seriesNameInput.value.trim().slice(0, 40);
    if (!name) { showToast('系列名称不能为空'); return; }
    s.name = name;
    s.desc = els.seriesDescInput.value.trim().slice(0, 100);
    saveSeries();
    els.seriesModalTitle.textContent = '系列 · ' + s.name;
    render();
    showToast('系列已更新');
  });
  els.seriesDeleteBtn.addEventListener('click', () => {
    const s = getSeries(activeSeriesId);
    if (!s) return;
    const bookCount = books.filter(b => b.seriesId === s.id).length;
    openConfirm({
      title: '删除系列',
      text: '确定删除系列「' + s.name + '」吗？' +
        (bookCount ? '其中 ' + bookCount + ' 本书会保留，仅解除系列归属。' : ''),
      buttons: [
        { label: '取消', value: null, kind: 'ghost' },
        { label: '删除', value: 'delete', kind: 'danger' }
      ],
      onConfirm: function (v) {
        if (v !== 'delete') return;
        series = series.filter(x => x.id !== s.id);
        books.forEach(b => { if (b.seriesId === s.id) b.seriesId = null; });
        activeSeriesId = null;
        saveSeries();
        saveBooks();
        closeSeriesModal();
        render();
        showToast('系列已删除，书籍保留');
      }
    });
  });

  // 确认弹窗
  els.confirmButtons.addEventListener('click', e => {
    const btn = e.target.closest('[data-confirm-value]');
    if (!btn) return;
    const raw = btn.getAttribute('data-confirm-value');
    let value;
    if (raw === 'null') value = null;
    else if (raw === 'true') value = true;
    else if (raw === 'false') value = false;
    else value = raw;
    // 约定：回调收到“按钮值”；若弹窗带输入框，回调内用 els.confirmInput.value 读取输入内容
    const cb = confirmCallback; // 先取回调再关闭（closeConfirm 会将其置空）
    closeConfirm();
    if (cb) cb(value);
  });
  els.confirmInput.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const primary = els.confirmButtons.querySelector('.btn-primary');
    if (primary) primary.click();
  });

  // 点击遮罩关闭
  [
    [els.bookModal, closeModal],
    [els.detailModal, closeDetail],
    [els.confirmModal, closeConfirm],
    [els.settingsModal, closeSettings],
    [els.statsModal, closeStats],
    [els.seriesModal, closeSeriesModal]
  ].forEach(pair => {
    const overlay = pair[0], closeFn = pair[1];
    overlay.addEventListener('click', e => {
      if (e.target === overlay) closeFn();
    });
  });

  // Escape 关闭
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!els.bookModal.hidden) closeModal();
    else if (!els.detailModal.hidden) closeDetail();
    else if (!els.confirmModal.hidden) closeConfirm();
    else if (!els.settingsModal.hidden) closeSettings();
    else if (!els.statsModal.hidden) closeStats();
    else if (!els.seriesModal.hidden) closeSeriesModal();
  });

  // 快捷键（输入框聚焦与弹窗打开时屏蔽，Esc 除外）
  function anyModalOpen() {
    return [els.bookModal, els.detailModal, els.confirmModal, els.settingsModal,
            els.statsModal, els.seriesModal].some(m => !m.hidden);
  }
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') return; // 已由上方处理
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' ||
              t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (anyModalOpen()) return;
    if ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === 'k') {
      e.preventDefault();
      els.searchInput.focus();
      els.searchInput.select();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === '/') {
      e.preventDefault();
      els.searchInput.focus();
      return;
    }
    if (layoutMode === 'shelf' && !els.shelfStage.hidden) {
      if (e.key === 'ArrowLeft') { e.preventDefault(); moveShelf(-1); return; }
      if (e.key === 'ArrowRight') { e.preventDefault(); moveShelf(1); return; }
      if (e.key === 'Enter' && shelfFocusId) {
        const onSpine = e.target && e.target.closest && e.target.closest('.spine-book');
        if (!onSpine) { e.preventDefault(); openDetail(shelfFocusId); }
        return;
      }
    }
    if (e.repeat) return;
    const k = String(e.key).toLowerCase();
    if (k === 'n') openModal();
    else if (k === 'd') els.themeToggle.click();
    else if (k === 's') openStats();
  });

  // 批量操作
  els.batchToggleBtn.addEventListener('click', () => setBatchMode(!batchMode));
  els.batchExitBtn.addEventListener('click', () => setBatchMode(false));
  els.batchBar.addEventListener('click', e => {
    const statusBtn = e.target.closest('[data-batch-status]');
    if (statusBtn) { applyBatchStatus(statusBtn.dataset.batchStatus); return; }
  });
  els.batchTagAddBtn.addEventListener('click', () => openBatchTagModal('add'));
  els.batchTagRemoveBtn.addEventListener('click', () => openBatchTagModal('remove'));
  els.batchDeleteBtn.addEventListener('click', openBatchDeleteConfirm);

  // 封面上传（500px / 0.75 强压缩）
  els.uploadCoverBtn.addEventListener('click', () => els.coverInput.click());
  els.coverInput.addEventListener('change', async () => {
    const file = els.coverInput.files && els.coverInput.files[0];
    els.coverInput.value = ''; // 允许重复选择同一文件
    if (!file) return;
    if (!file.type || file.type.indexOf('image/') !== 0) {
      showToast('请选择图片文件');
      return;
    }
    try {
      modalCover = await compressImage(file, COVER_MAX_DIM, COVER_QUALITY);
      updateCoverPreview();
    } catch (err) {
      showToast('图片读取失败，请换一张试试');
    }
  });
  els.removeCoverBtn.addEventListener('click', () => {
    modalCover = null;
    updateCoverPreview();
  });

  // 星级评分（再次点击同一颗星可清除）
  els.starRating.addEventListener('click', e => {
    const btn = e.target.closest('.star-btn');
    if (!btn) return;
    const v = Number(btn.dataset.value);
    modalRating = modalRating === v ? 0 : v;
    renderModalStars();
  });

  // 标签输入
  els.tagInput.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      addModalTag(els.tagInput.value);
      els.tagInput.value = '';
    } else if (e.key === 'Backspace' && !els.tagInput.value && modalTags.length) {
      modalTags.pop();
      renderModalTags();
      renderTagSuggest();
    }
  });
  els.tagChips.addEventListener('click', e => {
    const dot = e.target.closest('.tag-dot');
    if (dot) {
      cycleTagColor(dot.dataset.tag);
      renderModalTags();
      renderTagSuggest();
      render(); // 同步刷新书架卡片与筛选行的标签颜色
      return;
    }
    const rn = e.target.closest('.tag-rename');
    if (rn) { openTagRenameModal(rn.dataset.tag); return; }
    const btn = e.target.closest('.tag-remove');
    if (!btn) return;
    modalTags = modalTags.filter(t => t !== btn.dataset.tag);
    renderModalTags();
    renderTagSuggest();
  });
  els.tagSuggest.addEventListener('click', e => {
    const item = e.target.closest('.tag-suggest-item');
    if (!item) return;
    addModalTag(item.dataset.tag);
  });

  // 导出 / 复制
  els.exportBtn.addEventListener('click', exportData);
  els.copyDataBtn.addEventListener('click', copyDataToClipboard);

  // 外观设置
  els.settingsBtn.addEventListener('click', openSettings);
  els.settingsCloseBtn.addEventListener('click', closeSettings);
  els.uploadWallpaperBtn.addEventListener('click', () => els.wallpaperInput.click());
  els.wallpaperInput.addEventListener('change', async () => {
    const file = els.wallpaperInput.files && els.wallpaperInput.files[0];
    els.wallpaperInput.value = ''; // 允许重复选择同一文件
    if (!file) return;
    if (!file.type || file.type.indexOf('image/') !== 0) {
      showToast('请选择图片文件');
      return;
    }
    try {
      wallpaper.data = await compressImage(file, WALLPAPER_MAX_DIM, WALLPAPER_QUALITY);
      if (wallpaper.dim === 0) wallpaper.dim = 35; // 首次设壁纸默认加轻遮罩，保证内容可读
      applyWallpaper();
      saveWallpaper();
      showToast('壁纸已更新');
    } catch (err) {
      showToast('图片读取失败，请换一张试试');
    }
  });
  els.resetWallpaperBtn.addEventListener('click', () => {
    wallpaper = { data: null, blur: 0, dim: 0 };
    applyWallpaper();
    saveWallpaper();
    showToast('已恢复默认背景');
  });
  els.blurRange.addEventListener('input', () => {
    wallpaper.blur = Number(els.blurRange.value);
    els.blurValue.textContent = wallpaper.blur + 'px';
    document.documentElement.style.setProperty('--wp-blur', wallpaper.blur + 'px');
    scheduleSaveWallpaper();
  });
  els.dimRange.addEventListener('input', () => {
    wallpaper.dim = Number(els.dimRange.value);
    els.dimValue.textContent = wallpaper.dim + '%';
    document.documentElement.style.setProperty('--wp-dim', String(wallpaper.dim / 100));
    scheduleSaveWallpaper();
  });

  // 主题切换
  els.themeToggle.addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // ---------- Markdown（轻量：标题 / 无序列表 / 粗体 / 链接） ----------
  // 先分段转义再拼接，链接 URL 做协议白名单，杜绝 HTML 注入
  function renderMarkdown(text) {
    const raw = String(text || '');
    if (!raw.trim()) return '<p class="md-empty">暂无内容，点击「编辑」写点什么吧</p>';
    const lines = raw.split(/\r?\n/);
    let html = '';
    let inList = false;

    const inline = function (s) {
      let out = '';
      const re = /\[([^\]]+)\]\(([^()\s]+)\)/g;
      let last = 0, m;
      while ((m = re.exec(s)) !== null) {
        const label = m[1];
        const url = m[2];
        if (/^https?:\/\/[^\s"'<>]+$/i.test(url)) {
          out += escapeHtml(s.slice(last, m.index)) +
                 '<a href="' + escapeHtml(url) + '" target="_blank" rel="noopener noreferrer">' +
                 escapeHtml(label) + '</a>';
        } else {
          out += escapeHtml(s.slice(last, m.index)) + escapeHtml(m[0]);
        }
        last = m.index + m[0].length;
      }
      out += escapeHtml(s.slice(last));
      return out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    };

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (/^-\s+/.test(trimmed) || /^\*\s+/.test(trimmed)) {
        if (!inList) { html += '<ul>'; inList = true; }
        html += '<li>' + inline(trimmed.replace(/^(-|\*)\s+/, '')) + '</li>';
        continue;
      }
      if (inList) { html += '</ul>'; inList = false; }
      if (!trimmed) continue;
      if (/^###\s+/.test(trimmed) || /^##\s+/.test(trimmed)) {
        html += '<h5>' + inline(trimmed.replace(/^#{2,3}\s+/, '')) + '</h5>';
      } else if (/^#\s+/.test(trimmed)) {
        html += '<h4>' + inline(trimmed.replace(/^#\s+/, '')) + '</h4>';
      } else {
        html += '<p>' + inline(lines[i]) + '</p>';
      }
    }
    if (inList) html += '</ul>';
    return html;
  }

  // ---------- 初始化 ----------
  async function boot() {
    await initStorage();       // 决定存储后端、按需迁移、加载全部数据
    storageReady = true;       // 此后事件处理器产生的写入才会落库
    applyTheme(themePref);
    applyWallpaper();
    maybeSeedEmptyShelf();
    renderViewSelect();
    render();
  }
  boot();
})();
