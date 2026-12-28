#!/usr/bin/env node
// ============================================================
// P1-2 商品靜態頁預渲染（v2）
// 用途：從 Supabase 抓全部商品，產生：
//        /p/<id>.html   每件商品的靜態頁（含 OG + schema.org/Product）
//        /c/<slug>.html 各分類的靜態列表頁（裸石／原礦／半成品／成品）
//        /products.html 全商品靜態列表頁
//      並重建 sitemap.xml 與 robots.txt。
// 執行：node scripts/build-pages.mjs（由 GitHub Actions 自動跑）
// ============================================================

import { mkdir, writeFile, rm, access, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const SB_URL = 'https://obujbaevimyquefwgnxm.supabase.co';
// 讀商品只需要公開的 publishable key（products 對 anon 開放 SELECT，
// 這把 key 本來就公開在前台頁面裡，放這裡不增加風險）。
// 若日後收緊讀取權限，在 GitHub Secrets 設 SUPABASE_KEY 即可覆蓋。
const SB_KEY = process.env.SUPABASE_KEY || 'sb_publishable_jdHW-a9YVioP2VQh4Besuw_Z8J95PWi';

const SITE = 'https://blackshibaopal.com';
const LOGO = `${SITE}/logo.jpg`;

// ⚠️ 商品頁是否自動跳轉回首頁。
// false（建議）：商品頁保留完整內容，搜尋引擎與 AI 爬蟲才收得到；
//                訪客看到的是完整商品資訊 + 明顯的「查看完整商品」按鈕。
// true ：還原舊行為（一載入就 location.replace 回首頁）。
//        注意：開啟後 Google 會把 /p/*.html 視為轉址頁，幾乎不會收錄。
const AUTO_REDIRECT = false;

// ---- 聯絡管道與量測（與 index.html 的設定一致）----
const LINE_ID     = '684yeqho';        // LINE 官方帳號 ID（不含 @）
const IG_USERNAME = 'blackshibaopal';  // Instagram 帳號
const GA_ID       = 'G-P9BPKETKSK';    // GA4 評估 ID；留空 = 靜態頁不載入 GA
// 購買須知頁上線後，把網址填進來（例：`${SITE}/buy.html`），商品頁才會顯示連結；留空 = 不顯示
const BUY_INFO_URL = '';

// ---- 打磨課程頁（v1 骨架）----
// published=false：course.html 照常產生，但標記 noindex、不放進 sitemap 與頁尾連結，避免沒填完的頁面被搜尋到。
// 【待補】sessions：最近場次（日期、場地、剩餘名額）；feeText：學費（要先確認場地同意公開）。
// 填好後把 published 改成 true 即可上線。
const COURSE = {
  published: false,
  sessions: [],   // 例：{ date: '2027-01-10（六）', venue: '光冉工坊', seatsLeft: 2 }
  feeText: '',    // 例：'NT$2,380 起'；留空 = 頁面不顯示學費
};
const COURSE_LINE_MSG = '您好，我想問蛋白石打磨課的日期和名額';

const esc = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

// ---- 抓商品 ----
const res = await fetch(`${SB_URL}/rest/v1/products?select=*&order=created_at.desc`, {
  headers: { apikey: SB_KEY, Authorization: `Bearer ${SB_KEY}` }
});
if (!res.ok) {
  console.error('抓取商品失敗:', res.status, await res.text());
  process.exit(1);
}
const products = await res.json();
console.log(`抓到 ${products.length} 件商品`);

// 顯示用整理（不改資料庫）：重量欄的占位文字（「忘」「記」「量」三字）對外一律顯示「克拉待確認」，
// 商品頁、分類頁、全部商品、課堂看石頁、products-lite.json 都吃這份整理後的資料
const displayWeight = w => /\u5fd8\u8a18\u91cf/.test(String(w || '')) ? '克拉待確認' : w;
for (const p of products) p.weight = displayWeight(p.weight);

// ============================================================
// 0) 商品圖鏡像備份＋本站圖對照表（防 imgbb 等外部圖床慢或失效）
// ============================================================
// 只備份 http(s) 外部圖片；檔名＝網址 md5，已存在就跳過（天然去重）。
// 產出 backup/images/map.json（原網址 → 本站路徑），前台 index.html 與下面的靜態頁都優先用本站圖；
// 沒備份到的圖（下載失敗）才退回原網址。
await mkdir('backup/images', { recursive: true });
const IMG_MAP = {};
{
  let backed = 0, skipped = 0, failed = 0;
  const failedUrls = [];
  for (const p of products) {
    const imgs = Array.isArray(p.images) && p.images.length
      ? p.images.map(i => i && (i.src || i))
      : (p.image ? [p.image] : []);
    if (p.image) imgs.push(p.image);
    for (const u of new Set(imgs)) {
      if (!u || typeof u !== 'string' || !/^https?:\/\//.test(u)) continue;
      const ext = (u.match(/\.(jpe?g|png|webp|gif)(\?|$)/i) || [,'jpg'])[1].toLowerCase();
      const name = createHash('md5').update(u).digest('hex') + '.' + ext;
      const path = `backup/images/${name}`;
      try { await access(path); skipped++; IMG_MAP[u] = '/' + path; continue; } catch {}
      try {
        const r = await fetch(u);
        if (!r.ok) { failed++; failedUrls.push(`${p.name} ${r.status} ${u}`); continue; }
        await writeFile(path, Buffer.from(await r.arrayBuffer()));
        IMG_MAP[u] = '/' + path;
        backed++;
      } catch { failed++; failedUrls.push(`${p.name} fetch-error ${u}`); }
    }
  }
  await writeFile('backup/images/map.json', JSON.stringify(IMG_MAP, null, 1) + '\n');
  console.log(`圖片備份：新增 ${backed}、已存在 ${skipped}、失敗 ${failed}`);
  if (failedUrls.length) console.log('  備份失敗（原圖可能已失效，需重傳）：\n  ' + failedUrls.join('\n  '));
}
const localImg = u => (u && IMG_MAP[u]) ? SITE + IMG_MAP[u] : u;

// ---- 小工具 ----
const firstImage = p => {
  // 有標乾拍／濕拍時，主圖取第一張乾拍（乾在前、濕在後）
  const imgs = Array.isArray(p.images) && p.images.length
    ? sortByShot(p.images)
    : (p.image ? [{ src: p.image }] : []);
  // 只取 http(s) 圖片；base64 圖不能當 og:image，改用 logo
  const hit = imgs.map(i => i && i.src).find(u => u && /^https?:\/\//.test(u));
  return hit ? localImg(hit) : LOGO;
};

const descOf = p => {
  const d = (p.description || p.desc || '').replace(/\s+/g, ' ').trim();
  if (d) return d.slice(0, 150);
  const spec = [p.variety, p.origin || p.country, p.weight, p.size]
    .filter(Boolean).join('・');
  return (spec || '澳洲天然蛋白石').slice(0, 150);
};

// 體色 N 值（'N9 白色' → 9）；礦區（claim 欄，上游業者告知）正規化成三類
const toneN = p => { const m = String(p.body_tone || '').match(/N\s*([1-9])/i); return m ? Number(m[1]) : null; };
const mineLabel = p => {
  const c = String(p.claim || '');
  if (/lightning|閃電嶺/i.test(c)) return '閃電嶺';
  if (/andamooka|安達穆卡/i.test(c)) return 'Andamooka';
  if (/coober|庫伯/i.test(c)) return 'Coober Pedy';
  return c.trim();
};
const caratOf = p => { const m = String(p.weight || '').match(/([0-9]+(?:\.[0-9]+)?)/); return m ? Number(m[1]) : null; };
const prodNo = p => {
  const m = String(p.name || '').match(/#\s*([A-Z]?\d+)/);
  if (m) return '#' + m[1];
  const r = String(p.name || '').match(/原礦\s*\d+/);  // 原礦用「原礦01」編號，不用 #，避免跟裸石 #001 混淆
  return r ? r[0].replace(/\s+/g, '') : '';
};

// ---- 秤重商品（原礦）：price_unit='g' 時 price 是每克價，min_order_qty 是最少購買克數 ----
const isPerGram = p => p.price_unit === 'g';
const isRaw = p => p.category === '原礦';
const minQty = p => Number(p.min_order_qty) || 0;
// 原礦揭露文字（哥哥定稿，程式固定插入）
const RAW_DISCLOSURE = '秤重出貨：照片與影片為同批示意，每份實際內容不完全相同，依秤重隨機出貨。乾拍是收到時的樣子，濕拍是沾水後顏色較明顯的樣子。原礦未經切磨，火彩表現與磨製結果不保證。產地南澳、礦區 Coober Pedy 為上游業者標示；處理情形依上游業者告知為天然未處理。';
// 照片／影片拍攝方式：shot='dry' 乾拍、'wet' 濕拍；乾在前、濕在後，沒標的維持原順序
const SHOT_ORDER = { dry: 0, wet: 2 };
const SHOT_LABEL = { dry: '乾拍', wet: '濕拍' };
const shotOf = m => (m && typeof m === 'object' ? m.shot || '' : '');
const sortByShot = list => list.map((m, i) => ({ m, i }))
  .sort((a, b) => ((SHOT_ORDER[shotOf(a.m)] ?? 1) - (SHOT_ORDER[shotOf(b.m)] ?? 1)) || (a.i - b.i))
  .map(x => x.m);

const isSoldOut = p =>
  !(Number(p.stock) > 0) || p.status === '已售出' || p.status === '已預定';

const ntd = n => 'NT$' + (Number(n) || 0).toLocaleString('zh-TW');

// 詢價商品：價格欄填 99999（含）以上視為「歡迎私訊詢價」，頁面不顯示數字，
// 結構化資料也不輸出價格（不把佔位數字當成真實售價交給搜尋引擎）
const PRICE_ON_REQUEST_MIN = 99999;
const isPriceOnRequest = p => Number(p.price) >= PRICE_ON_REQUEST_MIN;
const priceText = p => {
  if (isPriceOnRequest(p)) return '歡迎私訊詢價';
  if (isPerGram(p)) return `${ntd(p.price)}/g` + (minQty(p) ? `・${minQty(p)}g 起購` : '');
  return ntd(p.price);
};
// 秤重商品結構化資料的價格：最低購買金額（沒填最少克數就用每克價）
const gramOfferPrice = p => (Number(p.price) || 0) * (minQty(p) || 1);
// LINE 用的短價格：「NT$10/g，100g 起購」
const rawPriceShort = p => `${ntd(p.price)}/g` + (minQty(p) ? `，${minQty(p)}g 起購` : '');
const offerOf = (p, url) => isPriceOnRequest(p) ? undefined : {
  '@type': 'Offer',
  url,
  priceCurrency: 'TWD',
  price: String(Number(p.price) || 0),
  // 秤重商品（哥哥選 b）：價格寫最低購買金額（每克價 × 最少克數），計量＝最少克數、基準單位 1 公克，
  // Google 依單位價格換算顯示「NT$10／1 g」，搜尋結果的價格是真實的最低購買金額，不會被讀成整包 NT$10
  ...(isPerGram(p) ? {
    price: String(gramOfferPrice(p)),
    priceSpecification: {
      '@type': 'UnitPriceSpecification',
      price: String(gramOfferPrice(p)),
      priceCurrency: 'TWD',
      referenceQuantity: {
        '@type': 'QuantitativeValue', value: minQty(p) || 1, unitCode: 'GRM',
        valueReference: { '@type': 'QuantitativeValue', value: 1, unitCode: 'GRM' }
      }
    },
    ...(minQty(p) ? { eligibleQuantity: { '@type': 'QuantitativeValue', minValue: minQty(p), unitCode: 'GRM' } } : {})
  } : {}),
  availability: isSoldOut(p)
    ? 'https://schema.org/SoldOut'
    : 'https://schema.org/InStock',
  seller: { '@type': 'Organization', name: '黑柴珠寶 BlackShibaOpal' }
};

// 規格表：只列出實際有值的欄位，讓靜態頁有足夠的可索引文字
const SPEC_FIELDS = [
  ['variety',        '品種'],
  ['country',        '國家'],
  ['origin',         '產地'],
  ['body_tone',      '體色 Body Tone'],
  ['play_of_colour', '遊彩 Play of Colour'],
  ['diaphaneity',    '透明度'],
  ['absorbency',     '吸水性'],
  ['treatment',      '處理方式'],
  ['weight',         '重量'],
  ['size',           '尺寸'],
  ['gaa_source',     '資訊來源'],
];
// 處理方式若來自上游業者說法，直接在值後面標明，避免讀成店家自行鑑定的保證
const specValue = (p, k) => (k === 'treatment' && p.gaa_source && /上游/.test(p.gaa_source))
  ? `${p[k]}（上游業者告知）` : p[k];
const specRows = p => SPEC_FIELDS
  .filter(([k]) => p[k])
  .map(([k, label]) =>
    `    <tr><th>${esc(label)}</th><td>${esc(specValue(p, k))}</td></tr>`).join('\n');

// ---- 分類定義（slug 用英文，避免中文檔名在各家主機出問題）----
const CATEGORIES = [
  { slug: 'loose',    name: '裸石',   en: 'Loose Stones',
    match: c => c === '裸石',
    intro: '澳洲天然蛋白石裸石，每顆皆標示產地、體色、重量尺寸與處理方式，可自行鑲嵌或收藏。' },
  { slug: 'raw',      name: '原礦',   en: 'Rough / Raw',
    match: c => c === '原礦',
    intro: '未經切磨的天然蛋白石原礦，保留開採時的原始樣貌，適合自行切磨或收藏。' },
  { slug: 'semi',     name: '半成品', en: 'Semi-finished',
    match: c => c === '半成品',
    intro: '已完成部分加工的蛋白石，可依需求接續製作成成品珠寶。' },
  { slug: 'finished', name: '成品',   en: 'Finished Jewellery',
    match: c => (c || '').startsWith('成品'),
    intro: '以天然蛋白石手工製作的成品珠寶，包含戒指、項鍊、耳環與手環。' },
];

// 沒有任何商品的分類不放進導覽列與 sitemap（分類頁照常產生，舊連結不會 404）
const NAV_CATEGORIES = CATEGORIES.filter(c => products.some(p => c.match(p.category)));

// ---- 商品頁：私訊按鈕與影片 ----
const enc = encodeURIComponent;
const contactHtml = (p, url) => {
  const sold = isSoldOut(p);
  const perGram = isPerGram(p);
  const msg = sold
    ? `您好，我看到「${p.name}」已售出，想詢問有沒有類似的蛋白石 ${url}`
    : perGram
      ? `您好，我想買${prodNo(p) || p.name}（${rawPriceShort(p)}），想買 ___ 克 ${url}`
      : `您好，我想詢問這個商品：${p.name}（${priceText(p)}） ${url}`;
  const meta = `data-inquiry="${sold ? 'similar' : 'product'}" data-item-id="${esc(p.id)}" data-item-name="${esc(p.name)}" data-price="${(isPriceOnRequest(p) || perGram) ? 0 : (Number(p.price) || 0)}"${perGram ? ` data-price-per-g="${Number(p.price) || 0}"` : ''}`;
  return `      <div class="contact">
        <a class="btn btn-line" href="https://line.me/R/oaMessage/@${LINE_ID}/?${enc(msg)}" target="_blank" rel="noopener" data-ch="line" ${meta}>${sold ? '用 LINE 詢問類似商品' : perGram ? '用 LINE 秤重下單' : '用 LINE 詢問這件'}</a>
        <a class="btn btn-ig" href="https://ig.me/m/${IG_USERNAME}" target="_blank" rel="noopener" data-ch="instagram" ${meta}>用 Instagram 私訊</a>
        <p class="hint">${perGram ? 'LINE 會自動帶入原礦編號、每克價與連結，填上想買的克數再送出；' : 'LINE 會自動帶入商品名稱與連結；'}用 Instagram 請貼上商品名稱或這頁網址。${BUY_INFO_URL ? `　<a href="${BUY_INFO_URL}">購買須知</a>` : ''}</p>
      </div>`;
};
// 舊影片網址（holypoet.github.io/BlackShibaOpal/videos/…）改用本站網址，省一次轉址
const normVideoUrl = u => String(u || '').replace(/^https?:\/\/holypoet\.github\.io\/BlackShibaOpal\//i, `${SITE}/`);
const videoHtml = (p, poster) => {
  const raw = isRaw(p);
  const vids = sortByShot(Array.isArray(p.videos) ? p.videos : [])
    .map(v => ({ u: normVideoUrl(v && typeof v === 'object' ? v.url : v), shot: shotOf(v) })).filter(x => x.u);
  if (!vids.length) return '';
  // 影片封面：有標乾拍／濕拍的影片不放照片封面，改預先載入第一格（橫式影片配方形照片封面比例不合）
  const posterOf = shot => shot ? '' : poster;
  const items = vids.map(({ u, shot }) => {
    if (/\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(u)) {
      const ps = posterOf(shot);
      // 原礦影片是 1280×720 橫式，用 16:9 框；其餘維持直式 9:16
      // 原礦影片有橫式（1280×720）也有直式（720×1280）：不放照片封面、預先載入第一格，框依影片本身比例
      const tag = `<video src="${esc(u)}"${ps ? ` poster="${esc(ps)}"` : ''}${raw ? ' class="natural"' : ''} controls playsinline preload="${ps ? 'none' : 'metadata'}"></video>`;
      return shot
        ? `    <figure class="shot"><figcaption class="shot-${shot}">${SHOT_LABEL[shot]}影片</figcaption>${tag}</figure>`
        : `    ${tag}`;
    }
    const yt = u.match(/(?:youtube\.com\/(?:watch\?v=|shorts\/|embed\/)|youtu\.be\/)([\w-]{6,})/);
    if (yt) return `    <iframe class="yt" src="https://www.youtube.com/embed/${yt[1]}?rel=0" loading="lazy" allowfullscreen title="${esc(p.name)} 影片"></iframe>`;
    const gd = u.match(/drive\.google\.com\/file\/d\/([\w-]+)/);
    if (gd) return `    <iframe src="https://drive.google.com/file/d/${gd[1]}/preview" loading="lazy" allowfullscreen title="${esc(p.name)} 影片"></iframe>`;
    return '';
  }).filter(Boolean);
  if (!items.length) return '';
  return `  <section class="videos">
    <h2>${raw ? '乾拍／濕拍影片' : '遊彩影片'}（${items.length}）</h2>
    <div class="vgrid">
${items.join('\n')}
    </div>
  </section>`;
};
// 原礦照片：靜態頁列出全部照片並標乾拍／濕拍（乾在前、濕在後）
const rawPhotoHtml = p => {
  if (!isRaw(p)) return '';
  const imgs = sortByShot(Array.isArray(p.images) ? p.images : [])
    .filter(i => i && i.src && /^https?:\/\//.test(i.src));
  if (!imgs.length) return '';
  const items = imgs.map((i, n) => {
    const shot = shotOf(i);
    return `    <figure class="shot">${shot ? `<figcaption class="shot-${shot}">${SHOT_LABEL[shot]}</figcaption>` : ''}<img src="${esc(localImg(i.src))}" alt="${esc(p.name)}${shot ? ' ' + SHOT_LABEL[shot] : ''} ${n + 1}" loading="lazy"></figure>`;
  });
  return `  <section class="videos">
    <h2>乾拍／濕拍照片（${items.length}）</h2>
    <div class="pgrid">
${items.join('\n')}
    </div>
  </section>`;
};
// 私訊按鈕點擊 → GA 事件（與首頁彈窗同名：contact_line / contact_instagram）
// 私訊按鈕點擊 → GA 事件 contact_line／contact_instagram；inquiry_type 分 product／similar／course，source_page 取自 <body data-page>
const contactTrackScript = `<script>document.addEventListener('click',function(e){var a=e.target.closest&&e.target.closest('a[data-ch]');if(!a||!window.gtag)return;var p={inquiry_type:a.dataset.inquiry||'product',source_page:document.body.dataset.page||'static'};if(a.dataset.itemId){p.item_id=a.dataset.itemId;p.item_name=a.dataset.itemName;p.price=Number(a.dataset.price)||0;p.currency='TWD';if(a.dataset.pricePerG){p.price_per_g=Number(a.dataset.pricePerG);p.price_unit='g';}}gtag('event','contact_'+a.dataset.ch,p);});</script>`;

// ---- 同類在售：同礦區、體色相近、價格相近的在售商品（最多 3 件）----
const inStock = products.filter(p => !isSoldOut(p));
const similarOf = p => {
  const tp = toneN(p), mp = mineLabel(p), pp = isPriceOnRequest(p) ? null : Number(p.price) || null;
  const topCat = c => String(c || '').startsWith('成品') ? '成品' : String(c || '');
  return inStock
    .filter(q => q.id !== p.id && isRaw(q) === isRaw(p))  // 原礦只推原礦；裸石、成品不推原礦
    .map(q => {
      let score = 0;
      if (mp && mineLabel(q) === mp) score += 3;
      const tq = toneN(q);
      if (tp != null && tq != null) { const d = Math.abs(tp - tq); score += d <= 1 ? 2 : d <= 2 ? 1 : d >= 4 ? -2 : 0; }  // 黑底配白底差太多，扣分
      const pq = isPriceOnRequest(q) ? null : Number(q.price) || null;
      let ratio = Infinity;
      if (pp && pq) { ratio = Math.max(pp, pq) / Math.min(pp, pq); score += ratio <= 1.6 ? 2 : ratio <= 2.5 ? 1 : 0; }
      if (topCat(q.category) === topCat(p.category)) score += 1;
      return { q, score, ratio };
    })
    .sort((a, b) => b.score - a.score || a.ratio - b.ratio)
    .slice(0, 3)
    .map(x => x.q);
};
const similarHtml = p => {
  const list = similarOf(p);
  if (!list.length) return '';
  return `  <section class="similar">
    <h2>${isSoldOut(p) ? '還在售的類似蛋白石' : '同類在售'}</h2>
    <div class="grid">
${list.map(cardHtml).join('\n')}
    </div>
  </section>`;
};

// ============================================================
// 共用版型
// ============================================================
const SHARED_CSS = `
:root{--bg:#08080d;--bg2:#0e0c16;--bg3:#13101e;--text:#e0dbd0;--muted:#8a8496;
      --accent:#9b85d8;--border:#26223a}
*{box-sizing:border-box}
body{font-family:Georgia,"Times New Roman",serif;background:var(--bg);color:var(--text);
     margin:0;line-height:1.7;-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
.wrap{max-width:1000px;margin:0 auto;padding:2rem 1.25rem 4rem}
header.site{border-bottom:1px solid var(--border);padding:1.25rem;text-align:center}
header.site .brand{font-size:15px;letter-spacing:4px;color:var(--text)}
header.site .tag{font-size:11px;letter-spacing:2px;color:var(--muted);margin-top:4px}
nav.cats{display:flex;gap:8px;justify-content:center;flex-wrap:wrap;
         padding:1rem;border-bottom:1px solid var(--border)}
nav.cats a{font-size:11px;letter-spacing:2px;padding:6px 16px;border:1px solid var(--border);
           color:var(--muted)}
nav.cats a:hover,nav.cats a[aria-current]{border-color:#5a5078;color:var(--accent);
           background:var(--bg3);text-decoration:none}
h1{font-size:1.6rem;font-weight:400;letter-spacing:1px;margin:1.5rem 0 .5rem}
.lede{color:var(--muted);font-size:14px;max-width:640px;margin-bottom:2rem}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:1.25rem}
.item{border:1px solid var(--border);background:var(--bg2);overflow:hidden;
      display:flex;flex-direction:column}
.item img{width:100%;aspect-ratio:1;object-fit:cover;display:block;background:var(--bg3)}
.item .body{padding:.85rem 1rem 1rem}
.item .cat{font-size:9px;letter-spacing:2px;color:var(--muted);text-transform:uppercase}
.item .name{font-size:14px;margin:.25rem 0}
.item .spec{font-size:11px;color:var(--muted)}
.item .price{font-size:14px;color:var(--accent);margin-top:.4rem}
.item .sold{font-size:11px;color:var(--muted)}
.empty{color:var(--muted);padding:3rem 0;text-align:center}
footer.site{border-top:1px solid var(--border);padding:2rem 1.25rem;text-align:center;
            color:var(--muted);font-size:12px}
footer.site a{margin:0 8px}
/* 單一商品頁 */
.product{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:2.5rem;
         align-items:start;margin-top:1.5rem}
.product img{width:100%;border:1px solid var(--border)}
.product h1{margin-top:0}
.price-lg{font-size:1.5rem;color:var(--accent);margin:.5rem 0 1rem}
table.spec{width:100%;border-collapse:collapse;font-size:13px;margin:1.25rem 0}
table.spec th,table.spec td{text-align:left;padding:.5rem .25rem;
         border-bottom:1px solid var(--border);vertical-align:top}
table.spec th{color:var(--muted);font-weight:400;width:38%;letter-spacing:1px}
.cta{display:inline-block;margin-top:1rem;padding:.85rem 1.75rem;border:1px solid #5a5078;
     color:var(--accent);letter-spacing:2px;font-size:13px}
.cta:hover{background:var(--bg3);text-decoration:none}
/* 商品頁：私訊按鈕與影片 */
.contact{margin-top:1.5rem;display:flex;flex-direction:column;gap:.6rem}
.btn{display:block;text-align:center;padding:.9rem 1rem;border-radius:6px;font-size:15px;letter-spacing:1px;
     font-family:inherit;text-decoration:none}
.btn:hover{text-decoration:none;opacity:.9}
.btn-line{background:#06c755;color:#fff}
.btn-ig{border:1px solid #5a5078;color:var(--accent)}
.contact .hint{font-size:12px;color:var(--muted);margin:.25rem 0 0}
.videos{margin-top:2.5rem}
.videos h2{font-size:1.1rem;font-weight:400;letter-spacing:1px;margin:0 0 1rem}
.vgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:1rem}
.vgrid video,.vgrid iframe{width:100%;aspect-ratio:9/16;max-height:520px;background:#000;border:1px solid var(--border);display:block}
.vgrid iframe.yt{aspect-ratio:16/9}
.vgrid video.natural{aspect-ratio:auto;height:auto;max-height:520px;object-fit:contain}
.vgrid figure.shot,.pgrid figure.shot{margin:0;position:relative}
.pgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:.75rem}
.pgrid img{width:100%;aspect-ratio:1;object-fit:cover;display:block;border:1px solid var(--border);background:var(--bg3)}
figure.shot figcaption{position:absolute;top:6px;left:6px;z-index:1;font-size:12px;letter-spacing:1px;padding:2px 8px;color:#fff;border-radius:2px;background:rgba(0,0,0,.6)}
figure.shot figcaption.shot-dry{background:rgba(120,90,40,.9)}
figure.shot figcaption.shot-wet{background:rgba(30,80,130,.9)}
.raw-note{font-size:.9rem;line-height:1.8;background:var(--bg3);border:1px solid var(--border);border-left:3px solid #8a7a50;padding:.75rem 1rem;margin:0 0 1rem;border-radius:3px}
.cta-sub{font-size:12px;margin-top:.75rem;display:inline-block}
/* 同類在售 */
.similar{margin-top:2.5rem}
.similar h2{font-size:1.1rem;font-weight:400;letter-spacing:1px;margin:0 0 1rem}
footer.site .course-cta a{color:var(--accent)}
/* 課堂看石頁 */
.class-head{display:flex;gap:1.5rem;align-items:center;flex-wrap:wrap;margin-bottom:1.5rem}
.class-head .qr{background:#fff;padding:10px;border-radius:6px;width:150px;height:150px}
.class-head .qr img{width:100%;height:100%;display:block}
.class-band{margin:2rem 0 1rem;font-size:1.2rem;font-weight:400;letter-spacing:1px;border-bottom:1px solid var(--border);padding-bottom:.4rem}
.class-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:1.25rem}
.class-card{border:1px solid var(--border);background:var(--card)}
.class-card img{width:100%;aspect-ratio:1/1;object-fit:cover;display:block}
.class-card video{width:100%;aspect-ratio:9/16;max-height:420px;background:#000;display:block}
.class-card .b{padding:1rem}
.class-card .no{font-size:2rem;letter-spacing:2px;color:var(--accent)}
.class-card .pr{font-size:1.3rem;margin:.25rem 0}
.class-card .sp{font-size:13px;color:var(--muted)}
/* 課程頁 */
.course p,.course li{line-height:1.9}
.course h2{font-size:1.15rem;font-weight:400;letter-spacing:1px;margin:2rem 0 .75rem}
@media(max-width:700px){.product{grid-template-columns:1fr;gap:1.5rem}}
`;

const shell = ({ title, desc, canonical, ogImage, jsonld, body, extraHead = '', robots = '', ga = true, page = 'static' }) => `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="${canonical}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="${esc(ogImage)}">
<meta property="og:url" content="${canonical}">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="${esc(ogImage)}">
${robots ? `<meta name="robots" content="${robots}">` : ''}
${extraHead}
${GA_ID && ga ? `<script async src="https://www.googletagmanager.com/gtag/js?id=${GA_ID}"></script>
<script>window.dataLayer=window.dataLayer||[];function gtag(){dataLayer.push(arguments);}gtag('js',new Date());gtag('config','${GA_ID}');</script>` : ''}
<script type="application/ld+json">${JSON.stringify(jsonld)}</script>
<style>${SHARED_CSS}</style>
</head>
<body data-page="${page}">
<header class="site">
  <div class="brand"><a href="${SITE}/">黑柴珠寶 BLACKSHIBAOPAL</a></div>
  <div class="tag">澳洲天然蛋白石 · 裸石 · 成品</div>
</header>
<nav class="cats">
  <a href="${SITE}/products.html">全部商品</a>
${NAV_CATEGORIES.map(c => `  <a href="${SITE}/c/${c.slug}.html">${c.name}</a>`).join('\n')}
</nav>
${body}
<footer class="site">
  <div>
    <a href="${SITE}/">首頁</a>
    <a href="${SITE}/products.html">全部商品</a>
    <a href="${SITE}/guide.html">蛋白石指南</a>
    <a href="${SITE}/guide-grading.html">分級知識</a>
    <a href="${SITE}/opal-tool.html">估價工具</a>
    <a href="${SITE}/about.html">關於我們</a>
  </div>
  <p class="course-cta">想上蛋白石打磨課？<a href="https://line.me/R/oaMessage/@${LINE_ID}/?${encodeURIComponent(COURSE_LINE_MSG)}" target="_blank" rel="noopener" data-ch="line" data-inquiry="course">用 LINE 問日期和名額</a>${COURSE.published ? `　<a href="${SITE}/course.html">課程介紹</a>` : ''}</p>
  <p>黑柴珠寶 BlackShibaOpal｜台灣天然蛋白石專門店</p>
</footer>
${contactTrackScript}
</body>
</html>
`;

// 商品卡片（分類頁 / 全商品頁共用）
const cardHtml = p => `  <article class="item">
    <a href="${SITE}/p/${encodeURIComponent(p.id)}.html">
      <img src="${esc(firstImage(p))}" alt="${esc(p.name)}" loading="lazy" width="300" height="300">
    </a>
    <div class="body">
      <div class="cat">${esc(p.category || '')}</div>
      <div class="name"><a href="${SITE}/p/${encodeURIComponent(p.id)}.html">${esc(p.name)}</a></div>
      ${(p.weight || p.size) ? `<div class="spec">${esc([p.weight, p.size ? p.size + ' mm' : ''].filter(Boolean).join(' · '))}</div>` : ''}
      <div class="price">${esc(priceText(p))}${isSoldOut(p) ? ' <span class="sold">（已售出／已預定）</span>' : ''}</div>
    </div>
  </article>`;

const listJsonld = (name, desc, url, list) => ({
  '@context': 'https://schema.org',
  '@type': 'CollectionPage',
  name, description: desc, url,
  isPartOf: { '@type': 'WebSite', name: '黑柴珠寶 BlackShibaOpal', url: SITE },
  mainEntity: {
    '@type': 'ItemList',
    numberOfItems: list.length,
    // 私訊詢價商品沒有可公開的價格，Google 規定商品標記要有 offers（且 offers 必須有價格），
    // 所以只列名稱與網址、不包成 Product，避免「缺少 offers」錯誤，也不寫假價格或假評價
    itemListElement: list.map((p, i) => isPriceOnRequest(p) ? ({
      '@type': 'ListItem',
      position: i + 1,
      name: p.name,
      url: `${SITE}/p/${encodeURIComponent(p.id)}.html`
    }) : ({
      '@type': 'ListItem',
      position: i + 1,
      item: {
        '@type': 'Product',
        name: p.name,
        url: `${SITE}/p/${encodeURIComponent(p.id)}.html`,
        image: firstImage(p),
        description: descOf(p),
        sku: p.id,
        brand: { '@type': 'Brand', name: '黑柴珠寶 BlackShibaOpal' },
        offers: offerOf(p, `${SITE}/p/${encodeURIComponent(p.id)}.html`)
      }
    }))
  }
});

// ============================================================
// 1) 每件商品的靜態頁
// ============================================================
await rm('p', { recursive: true, force: true });
await mkdir('p', { recursive: true });

for (const p of products) {
  const url   = `${SITE}/p/${encodeURIComponent(p.id)}.html`;
  const spa   = `${SITE}/?p=${encodeURIComponent(p.id)}`;
  const img   = firstImage(p);
  const desc  = descOf(p);
  const title = `${p.name}｜黑柴珠寶 BlackShibaOpal`;
  const price = Number(p.price) || 0;
  const rows  = specRows(p);

  // 私訊詢價商品：不輸出 Product（沒有可公開的價格就不能有合規的 offers），改用一般網頁標記
  const jsonld = isPriceOnRequest(p) ? {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    name: p.name,
    url,
    description: desc,
    primaryImageOfPage: img
  } : {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: p.name,
    image: [img],
    description: desc,
    sku: p.id,
    brand: { '@type': 'Brand', name: '黑柴珠寶 BlackShibaOpal' },
    ...(p.variety ? { category: p.variety } : {}),
    offers: offerOf(p, url)
  };

  const body = `<main class="wrap">
  <article class="product">
    <div><img src="${esc(img)}" alt="${esc(p.name)}" width="600"></div>
    <div>
      <div class="item"><div class="cat" style="border:0;padding:0;background:0">${esc(p.category || '')}</div></div>
      <h1>${esc(p.name)}</h1>
      <div class="price-lg">${esc(priceText(p))}${isSoldOut(p) ? '　<span class="sold">已售出／已預定</span>' : ''}</div>
${isRaw(p) ? `      <p class="raw-note">${esc(RAW_DISCLOSURE)}</p>\n` : ''}      <p>${esc(desc)}</p>
${rows ? `      <table class="spec">\n${rows}\n      </table>` : ''}
${contactHtml(p, url)}
      <a class="cta-sub" href="${spa}">在主站查看全部照片 →</a>
    </div>
  </article>
${rawPhotoHtml(p)}
${videoHtml(p, img)}
${similarHtml(p)}
</main>`;

  const html = shell({
    title, desc, canonical: url, ogImage: img, jsonld, body,
    extraHead: '<meta property="og:type" content="product">',
    page: 'product_page'
  }) + (AUTO_REDIRECT
    ? `<script>location.replace(${JSON.stringify(spa)});</script>\n`
    : '');

  await writeFile(`p/${p.id}.html`, html);
}
console.log(`已產生 ${products.length} 頁 → /p/${AUTO_REDIRECT ? '（自動轉址：開啟）' : '（自動轉址：關閉，內容可被索引）'}`);

// ============================================================
// 2) 分類靜態頁 /c/<slug>.html
// ============================================================
await rm('c', { recursive: true, force: true });
await mkdir('c', { recursive: true });

for (const cat of CATEGORIES) {
  const list = products.filter(p => cat.match(p.category));
  const url = `${SITE}/c/${cat.slug}.html`;
  const title = `${cat.name}｜澳洲天然蛋白石 ${cat.en}｜黑柴珠寶`;
  const desc = `${cat.intro}目前共 ${list.length} 件商品。`;
  const body = `<main class="wrap">
  <h1>${esc(cat.name)}　<span style="font-size:.7em;color:var(--muted)">${esc(cat.en)}</span></h1>
  <p class="lede">${esc(cat.intro)}目前共 ${list.length} 件商品。</p>
${list.length
    ? `  <div class="grid">\n${list.map(cardHtml).join('\n')}\n  </div>`
    : `  <p class="empty">此分類目前沒有上架中的商品，歡迎<a href="${SITE}/">回首頁</a>看看其他品項。</p>`}
</main>`;

  await writeFile(`c/${cat.slug}.html`, shell({
    title, desc, canonical: url, page: 'category',
    ogImage: list.length ? firstImage(list[0]) : LOGO,
    jsonld: listJsonld(`${cat.name} ${cat.en}`, cat.intro, url, list),
    body
  }));
  console.log(`  /c/${cat.slug}.html → ${list.length} 件`);
}

// ============================================================
// 3) 全商品靜態頁 /products.html
// ============================================================
{
  const url = `${SITE}/products.html`;
  const title = '全部商品｜澳洲天然蛋白石裸石・原礦・成品珠寶｜黑柴珠寶';
  const intro = '黑柴珠寶目前上架的所有澳洲天然蛋白石，包含裸石與手工成品。每件皆標示產地、體色、重量尺寸與處理方式，看中哪件可報編號私訊詢問。';
  const desc = `${intro}目前共 ${products.length} 件。`;
  const body = `<main class="wrap">
  <h1>全部商品</h1>
  <p class="lede">${esc(intro)}目前共 ${products.length} 件。</p>
${products.length
    ? `  <div class="grid">\n${products.map(cardHtml).join('\n')}\n  </div>`
    : `  <p class="empty">目前沒有上架中的商品。</p>`}
</main>`;

  await writeFile('products.html', shell({
    title, desc, canonical: url, page: 'products_list',
    ogImage: products.length ? firstImage(products[0]) : LOGO,
    jsonld: listJsonld('全部商品', intro, url, products),
    body
  }));
  console.log(`已產生 /products.html（${products.length} 件）`);
}

// ============================================================
// 3b) products-lite.json：在售商品精簡資料（估價工具「條件相近的在售石」用）
// ============================================================
await writeFile('products-lite.json', JSON.stringify({
  generated_at: new Date().toISOString(),
  // 原礦（秤重販售）不給估價工具推薦：估價工具配對的是單顆石頭
  items: inStock.filter(p => !isRaw(p) && !isPerGram(p)).map(p => ({
    id: p.id, no: prodNo(p), name: p.name,
    price: isPriceOnRequest(p) ? null : (Number(p.price) || 0), price_text: priceText(p),
    url: `${SITE}/p/${encodeURIComponent(p.id)}.html`, img: firstImage(p),
    carat: caratOf(p), weight: p.weight || '', size: p.size || '',
    tone: toneN(p), body_tone: p.body_tone || '', mine: mineLabel(p),
    diaphaneity: p.diaphaneity || '', category: p.category || ''
  }))
}) + '\n');
console.log(`已產生 /products-lite.json（在售 ${inStock.filter(p => !isRaw(p) && !isPerGram(p)).length} 件，不含原礦）`);

// ============================================================
// 3c) 課堂看石頁 /class.html（上課用平板給學員看；noindex、不進 sitemap、不載 GA）
// ============================================================
{
  const bands = [
    ['NT$10,000–30,000', p => !isPriceOnRequest(p) && p.price >= 10000 && p.price <= 30000],
    ['NT$3,000–10,000',  p => !isPriceOnRequest(p) && p.price >= 3000 && p.price < 10000],
    ['NT$3,000 以下',     p => !isPriceOnRequest(p) && p.price < 3000],
    ['NT$30,000 以上・詢價', p => isPriceOnRequest(p) || p.price > 30000],
  ];
  const card = p => {
    const vids = (Array.isArray(p.videos) ? p.videos : []).map(v => normVideoUrl(v && typeof v === 'object' ? v.url : v)).filter(u => /\.(mp4|webm|mov|m4v)(\?|#|$)/i.test(u));
    const spec = [mineLabel(p) && `礦區 ${mineLabel(p)}`, p.body_tone, p.weight, p.size && `${p.size} mm`].filter(Boolean).join(' · ');
    // 編號與價格放最上面；有影片就只放影片（封面就是同一張主圖），沒有影片才放照片
    return `    <article class="class-card">
      <div class="b">
        <div class="no">${esc(prodNo(p))}</div>
        <div class="pr">${esc(priceText(p))}</div>
        <div class="sp">${esc(spec)}</div>
      </div>
${vids[0]
  ? `      <video src="${esc(vids[0])}" poster="${esc(firstImage(p))}" controls playsinline preload="none"></video>`
  : `      <img src="${esc(firstImage(p))}" alt="${esc(p.name)}" loading="lazy">`}
    </article>`;
  };
  const sections = bands.map(([label, fn]) => {
    // 課堂看石頁只放單顆石頭；原礦（秤重販售）不放
    const list = inStock.filter(p => !isRaw(p) && !isPerGram(p)).map(p => ({ ...p, price: Number(p.price) || 0 })).filter(fn);
    return list.length ? `  <h2 class="class-band">${esc(label)}（${list.length}）</h2>\n  <div class="class-grid">\n${list.map(card).join('\n')}\n  </div>` : '';
  }).filter(Boolean).join('\n');
  const body = `<main class="wrap">
  <div class="class-head">
    <div class="qr"><img src="${SITE}/qr-line.svg" alt="黑柴珠寶 LINE 官方帳號 QR code"></div>
    <div>
      <h1>課堂看石</h1>
      <p class="lede">看中哪一顆，記下編號，掃左邊 QR code 加 LINE 跟我說編號就好。<br><span style="font-size:13px;color:var(--muted)">礦區為上游業者標示。</span></p>
    </div>
  </div>
${sections || '  <p class="empty">目前沒有在售的商品。</p>'}
</main>`;
  await writeFile('class.html', shell({
    title: '課堂看石｜黑柴珠寶', desc: '黑柴珠寶課堂看石清單', canonical: `${SITE}/class.html`,
    ogImage: LOGO, jsonld: { '@context': 'https://schema.org', '@type': 'WebPage', name: '課堂看石' },
    body, robots: 'noindex,nofollow', ga: false, page: 'class'
  }));
  console.log(`已產生 /class.html（在售 ${inStock.filter(p => !isRaw(p) && !isPerGram(p)).length} 件，不含原礦，noindex）`);
}

// ============================================================
// 3d) 打磨課程頁 /course.html（v1 骨架；COURSE.published=false 時 noindex、不進 sitemap）
// ============================================================
{
  const lineHref = `https://line.me/R/oaMessage/@${LINE_ID}/?${encodeURIComponent(COURSE_LINE_MSG)}`;
  const sessionsHtml = COURSE.sessions.length
    ? `<ul>\n${COURSE.sessions.map(x => `      <li>${esc(x.date)}　${esc(x.venue)}${x.seatsLeft != null ? `　剩 ${esc(String(x.seatsLeft))} 個名額` : ''}</li>`).join('\n')}\n    </ul>`
    : `<p>場次確認後公布；想先排隊，直接用 LINE 問日期和名額。</p>`;
  const body = `<main class="wrap course">
  <h1>蛋白石打磨課程</h1>
  <p class="lede">第一次碰蛋白石也可以來，先親手磨一顆回家，再決定要不要收藏。</p>
  <h2>上課方式</h2>
  <ul>
    <li>每月 1–2 堂，小班制，每堂 3–4 人。</li>
    <li>地點：光冉工坊、大石文創（台北文山，政大附近）。</li>
  </ul>
  <h2>最近場次</h2>
  ${sessionsHtml}
${COURSE.feeText ? `  <h2>學費</h2>\n  <p>${esc(COURSE.feeText)}</p>\n` : ''}  <h2>怎麼報名</h2>
  <p>先用 LINE 確認日期和名額，確認後再談付款，不要直接匯款。</p>
  <div class="contact">
    <a class="btn btn-line" href="${lineHref}" target="_blank" rel="noopener" data-ch="line" data-inquiry="course">用 LINE 問日期和名額</a>
  </div>
  <h2>上完課想挑一顆石頭？</h2>
  <p><a href="${SITE}/products.html">看目前在售的蛋白石 →</a></p>
</main>`;
  await writeFile('course.html', shell({
    title: '蛋白石打磨課程｜黑柴珠寶', desc: '黑柴珠寶蛋白石打磨課程：每月 1–2 堂小班制，親手磨一顆澳洲蛋白石。',
    canonical: `${SITE}/course.html`, ogImage: LOGO,
    jsonld: { '@context': 'https://schema.org', '@type': 'WebPage', name: '蛋白石打磨課程' },
    body, robots: COURSE.published ? '' : 'noindex,nofollow', page: 'course'
  }));
  console.log(`已產生 /course.html（${COURSE.published ? '已上線' : '骨架版，noindex'}）`);
}

// ============================================================
// 4) sitemap.xml
// ============================================================
const today = new Date().toISOString().slice(0, 10);
const urlBlock = (loc, lastmod, changefreq, priority, extra = '') => `  <url>
    <loc>${loc}</loc>
    <lastmod>${lastmod}</lastmod>
    <changefreq>${changefreq}</changefreq>
    <priority>${priority}</priority>${extra}
  </url>`;

const staticUrls = [
  urlBlock(`${SITE}/`, today, 'weekly', '1.0',
    `\n    <xhtml:link rel="alternate" hreflang="zh-TW" href="${SITE}/"/>` +
    `\n    <xhtml:link rel="alternate" hreflang="en" href="${SITE}/?lang=en"/>`),
  urlBlock(`${SITE}/products.html`, today, 'daily', '0.95'),
  ...NAV_CATEGORIES.map(c => urlBlock(`${SITE}/c/${c.slug}.html`, today, 'daily', '0.9')),
  urlBlock(`${SITE}/guide.html`, '2026-06-17', 'monthly', '0.8'),
  urlBlock(`${SITE}/guide-type123.html`, '2026-06-17', 'monthly', '0.8'),
  urlBlock(`${SITE}/guide-where-to-buy.html`, today, 'monthly', '0.9'),
  urlBlock(`${SITE}/guide-grading.html`, today, 'monthly', '0.9'),
  urlBlock(`${SITE}/guide-care.html`, today, 'monthly', '0.9'),
  urlBlock(`${SITE}/opal-tool.html`, today, 'monthly', '0.8'),
  urlBlock(`${SITE}/about.html`, today, 'yearly', '0.7'),
  ...(COURSE.published ? [urlBlock(`${SITE}/course.html`, today, 'weekly', '0.9')] : []),
].join('\n');

const productUrls = products.map(p => urlBlock(
  `${SITE}/p/${encodeURIComponent(p.id)}.html`,
  (p.updated_at || p.created_at || '').slice(0, 10) || today,
  'weekly', '0.7'
)).join('\n');

const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"
        xmlns:xhtml="http://www.w3.org/1999/xhtml">
${staticUrls}
${productUrls}
</urlset>
`;
await writeFile('sitemap.xml', sitemap);
const totalUrls = (sitemap.match(/<loc>/g) || []).length;
console.log(`sitemap.xml 已更新（${totalUrls} 個網址）`);

// ============================================================
// 5) robots.txt（保留站上原有的 AI 爬蟲開放設定）
// ============================================================
await writeFile('robots.txt', `User-agent: *
Allow: /

# 允許 AI 爬蟲
User-agent: GPTBot
Allow: /

User-agent: OAI-SearchBot
Allow: /

User-agent: ChatGPT-User
Allow: /

User-agent: ClaudeBot
Allow: /

User-agent: Claude-Web
Allow: /

User-agent: PerplexityBot
Allow: /

User-agent: Google-Extended
Allow: /

User-agent: Googlebot
Allow: /

User-agent: Bingbot
Allow: /

Sitemap: ${SITE}/sitemap.xml
`);
console.log('robots.txt 已更新');

// ===== 首頁靜態快照：把在售商品卡片寫進 index.html 的標記之間 =====
// 只替換 <!--HOME-SNAPSHOT:START-->…<!--HOME-SNAPSHOT:END--> 與 <!--HOME-TITLE:START-->…<!--HOME-TITLE:END-->；
// 找不到標記就跳過，不動 index.html 其他任何地方。內容只依商品資料決定（不含時間戳），重複執行結果相同。
// 訪客端 JavaScript 載入後會清空商品區並用資料庫即時資料重畫，所以這份快照只給不執行 JavaScript 的爬蟲看。
{
  const homePath = 'index.html';
  const home = await readFile(homePath, 'utf8');
  const SNAP = /(<!--HOME-SNAPSHOT:START-->)[\s\S]*?(<!--HOME-SNAPSHOT:END-->)/;
  const TITLE = /(<!--HOME-TITLE:START-->)[\s\S]*?(<!--HOME-TITLE:END-->)/;
  if (!SNAP.test(home) || !TITLE.test(home)) {
    console.warn('⚠ index.html 找不到首頁快照標記，略過首頁快照（index.html 未修改）');
  } else {
    const badge = p => p.status === '熱門' ? '<span class="card-status hot">熱門</span>' : '';
    const card = p => {
      const img = firstImage(p);
      const spec = [p.weight, p.size ? `${p.size} mm` : ''].filter(Boolean).join(' · ');
      return `<a class="card" href="p/${encodeURIComponent(p.id)}.html">` +
        `<div class="card-img">${img && img !== LOGO ? `<img src="${esc(img)}" alt="${esc(p.name)}" loading="lazy">` : ''}${badge(p)}</div>` +
        `<div class="card-body"><div class="card-category">${esc(p.category || '')}</div>` +
        `<div class="card-name">${esc(p.name)}</div>` +
        (spec ? `<div class="card-spec">${esc(spec)}</div>` : '') +
        `<div class="card-price">${esc(priceText(p))}</div></div></a>`;
    };
    const cards = inStock.map(card).join('\n');
    // 用函式替換：價格含「NT$10」這類字串，若用字串替換，$1、$10 會被當成群組參照
    const next = home
      .replace(SNAP, (_, a, b) => `${a}\n${cards}\n${b}`)
      .replace(TITLE, (_, a, b) => `${a}在售商品 ${inStock.length} 件${b}`);
    if (next !== home) {
      await writeFile(homePath, next);
      console.log(`已更新 index.html 首頁快照（在售 ${inStock.length} 件）`);
    } else {
      console.log('index.html 首頁快照無變更');
    }
  }
}
