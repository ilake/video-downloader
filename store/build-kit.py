# Build store/submit-kit.html from store/listing.md. Works from any directory.
import html, os, re, shutil
os.chdir(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
ROOT = os.getcwd()

# Copy the images into one upload folder per language, so the file picker can find them in one place.
def stage(fs):
    d = f'store/upload/{fs}'
    os.makedirs(d, exist_ok=True)
    files = [(f'store/screenshots/{fs}-{k}.png', f'screenshot-{k}.png') for k in (1, 2, 3)]
    files += [(f'store/promo/small-{fs}.png', 'promo-small-440x280.png'), (f'store/promo/marquee-{fs}.png', 'promo-marquee-1400x560.png')]
    for a, b in files: shutil.copyfile(a, f'{d}/{b}')
    return d
os.makedirs('store/upload', exist_ok=True)
shutil.copyfile('icons/icon128.png', 'store/upload/icon-128.png')
src = open('store/listing.md', encoding='utf-8').read()

def section(title):
    m = re.search(r'^### ' + re.escape(title) + r'\s*\n(.*?)(?=^### |^## |^---|\Z)', src, re.S | re.M)
    assert m, title
    return m.group(1).strip()

def bullets(title):
    out = {}
    for line in section(title).splitlines():
        m = re.match(r'- (en|zh-TW|ja|zh-CN): (.*)', line)
        if m: out[m.group(1)] = m.group(2)
    return out

LANGS = [('en', 'English', 'en', '預設語言'), ('zh-TW', '繁體中文', 'zh_TW', ''), ('ja', '日本語', 'ja', ''), ('zh-CN', '简体中文', 'zh_CN', '')]
DESC = {'en': 'Detailed description — English', 'zh-TW': '詳細說明 — 繁體中文', 'ja': '詳細説明 — 日本語', 'zh-CN': '详细说明 — 简体中文'}
names, shorts = bullets('Name / 名稱'), bullets('Short description (max 132 characters) / 簡短說明（最多 132 字元）')
single = bullets('Single purpose / 單一用途')
remote = bullets('Remote code / 遠端程式碼')

perms = []
body = section('Permission justifications / 權限用途說明')
for m in re.finditer(r'\*\*(.+?)\*\*\n((?:- .*\n?)+)', body):
    d = {}
    for line in m.group(2).splitlines():
        mm = re.match(r'- (en|zh-TW|ja|zh-CN): (.*)', line)
        if mm: d[mm.group(1)] = mm.group(2)
    perms.append((m.group(1).replace('`', ''), d))
assert len(perms) == 7, len(perms)

privacy_url = section('Privacy policy URL / 隱私權政策網址').splitlines()[0].strip()
support_url = section('Support / 支援').splitlines()[0].strip()
assert privacy_url.startswith('https://') and support_url.startswith('https://')

n = 0
def copy(text, label='', note='', rows=None):
    global n; n += 1
    e = html.escape(text)
    lines = rows or min(18, text.count('\n') + 1 + len(text) // 90)
    field = f'<textarea id="f{n}" readonly rows="{lines}">{e}</textarea>' if '\n' in text or len(text) > 90 else f'<input id="f{n}" readonly value="{e}">'
    return f'''<div class="field"><div class="lab"><span>{html.escape(label)}</span>{f'<em>{note}</em>' if note else ''}<button data-t="f{n}">複製</button></div>{field}</div>'''

def ref(text, label):
    return f'<div class="field ref"><div class="lab"><span>{label}</span><em>不用填，後台從 ZIP 自動讀取</em></div><div class="ro">{html.escape(text)}</div></div>'

def img(path, size, label):
    full = f'{ROOT}/store/{path}'
    return f'<figure><img src="{path}"><figcaption><b>{label}</b> · {size}<br><code>{html.escape(os.path.basename(path))}</code><button class="cp" data-p="{html.escape(full)}">複製檔案路徑</button></figcaption></figure>'

P = []
P.append('''<section id="s1"><h2><span>1</span>帳號（自己在後台做）</h2>
<ul class="todo"><li>註冊開發者帳號，付一次 US$5。</li><li>Google 帳號開兩步驟驗證。</li><li>驗證聯絡信箱。</li><li>交易者聲明選「非交易者」（個人免費作品）。</li></ul></section>''')
P.append(f'''<section id="s2"><h2><span>2</span>Package：上傳 ZIP</h2>
<p>按「New item」，上傳這個檔：</p>{copy(f"{os.path.dirname(ROOT)}/video-downloader-{__import__('json').load(open('manifest.json'))['version']}.zip", 'ZIP 路徑', '在檔案選擇視窗按 ⌘⇧G 貼上')}</section>''')

tabs = ''.join(f'<button class="tab{" on" if i == 0 else ""}" data-l="{c}">{name}{f" <small>{tag}</small>" if tag else ""}</button>' for i, (c, name, _, tag) in enumerate(LANGS))
panes = []
for i, (c, name, fs, tag) in enumerate(LANGS):
    d = section(DESC[c])
    folder = stage(fs)
    g = ''.join(img(f'upload/{fs}/screenshot-{k}.png', '1280×800', f'截圖 {k}') for k in (1, 2, 3))
    g += img(f'upload/{fs}/promo-small-440x280.png', '440×280', '小型宣傳圖') + img(f'upload/{fs}/promo-marquee-1400x560.png', '1400×560', '大型宣傳圖')
    panes.append(f'''<div class="pane{" on" if i == 0 else ""}" data-l="{c}">
{ref(names[c], '名稱')}{ref(shorts[c], '簡短說明')}
{copy(d, 'Description 說明', f'{len(d)} 字元')}
<h3>Graphic assets 圖片</h3>
{copy(f'{ROOT}/{folder}', '上傳資料夾', '這個語言的 5 張圖都在這裡')}
<ol class="steps"><li>在後台按上傳，打開檔案選擇視窗。</li><li>按 <kbd>⌘</kbd><kbd>⇧</kbd><kbd>G</kbd>，貼上資料夾路徑，按 <kbd>Enter</kbd>。</li><li>截圖可以按住 <kbd>⌘</kbd> 一次選 3 張。宣傳圖各有自己的上傳框，各選一張。</li></ol>
<p class="hint">也可以按每張圖下的「複製檔案路徑」，在檔案選擇視窗按 ⌘⇧G 貼上，直接選到那張圖。</p>
<div class="grid">{g}</div></div>''')
P.append(f'''<section id="s3"><h2><span>3</span>Store listing：商店資訊</h2>
<p>先填英文（預設語言）。其他語言在頁面上方的語言選單加入後，再各填一次說明和圖片。</p>
<div class="once">{copy('Tools', 'Category 類別', '只填一次')}{img('upload/icon-128.png', '128×128', 'Store icon 商店圖示（只傳一次）')}</div>
<div class="tabs">{tabs}</div>{''.join(panes)}
<h3>Additional fields 其他欄位（只填一次）</h3>
{copy(support_url, 'Support URL 支援網址')}
<p class="hint">Homepage URL 可以留空，或也填上面這個網址。宣傳影片是選填，可以不填。</p></section>''')

pr = ''.join(f'''{copy(d['en'], f'{k}', '貼英文')}<details><summary>中文說明</summary>{html.escape(d['zh-TW'])}</details>''' for k, d in perms)
P.append(f'''<section id="s4"><h2><span>4</span>Privacy practices：隱私權做法</h2>
<p>這一頁只有一份，全部填英文。</p>
{copy(single['en'], 'Single purpose 單一用途')}<details><summary>中文說明</summary>{html.escape(single['zh-TW'])}</details>
<h3>Permission justification 權限用途</h3>{pr}
<h3>Remote code 遠端程式碼</h3><p>選 <b>No, I am not using remote code</b>。</p>
<h3>Data usage 資料使用</h3>
<ul class="todo"><li>☑ Web history（網頁瀏覽記錄）</li><li>☑ Website content（網站內容）</li><li>☐ 其他類型都不勾</li><li>下方三項聲明都勾。</li></ul>
{copy(privacy_url, 'Privacy policy URL 隱私權政策網址')}</section>''')
P.append('''<section id="s5"><h2><span>5</span>Distribution：發布設定</h2>
<ul class="todo"><li>Payments：Free。</li><li>Visibility：Public。</li><li>Regions：All regions。</li></ul></section>
<section id="s6"><h2><span>6</span>送審</h2><ul class="todo"><li>按「Submit for review」。</li><li>可以勾「審核通過後不要自動發布」，通過後再自己按發布。</li></ul></section>''')

nav = ''.join(f'<a href="#s{i}">{i}. {t}</a>' for i, t in enumerate(['帳號', 'ZIP', '商店資訊', '隱私權', '發布', '送審'], 1))
page = f'''<!doctype html><html lang="zh-Hant"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Chrome Web Store 上架資料包</title><style>
:root {{ --ink:#0f172a; --mut:#64748b; --line:#e2e8f0; --bg:#f8fafc; --acc:#2563eb; }}
* {{ box-sizing:border-box; }}
body {{ margin:0; font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang TC","Hiragino Sans",sans-serif; color:var(--ink); background:var(--bg); }}
header {{ position:sticky; top:0; z-index:5; background:#fff; border-bottom:1px solid var(--line); padding:12px 24px; display:flex; gap:20px; align-items:center; flex-wrap:wrap; }}
header b {{ font-size:16px; }} header nav {{ display:flex; gap:4px; flex-wrap:wrap; }}
header a {{ color:var(--mut); text-decoration:none; padding:4px 10px; border-radius:6px; font-size:14px; }} header a:hover {{ background:var(--bg); color:var(--ink); }}
main {{ max-width:980px; margin:0 auto; padding:24px; }}
section {{ background:#fff; border:1px solid var(--line); border-radius:12px; padding:20px 24px; margin-bottom:20px; scroll-margin-top:70px; }}
h2 {{ margin:0 0 12px; font-size:19px; display:flex; align-items:center; gap:10px; }}
h2 span {{ width:28px; height:28px; border-radius:50%; background:var(--acc); color:#fff; display:grid; place-items:center; font-size:14px; }}
h3 {{ font-size:15px; margin:22px 0 8px; }} p {{ margin:8px 0; }} .hint {{ color:var(--mut); font-size:13px; }}
.todo {{ margin:0; padding-left:20px; }}
.field {{ margin:12px 0; }}
.lab {{ display:flex; align-items:center; gap:10px; margin-bottom:4px; font-weight:600; font-size:14px; }}
.lab em {{ font-style:normal; font-weight:400; color:var(--mut); font-size:12px; }}
.lab button {{ margin-left:auto; border:0; background:var(--acc); color:#fff; border-radius:6px; padding:4px 14px; font-size:13px; cursor:pointer; }}
.lab button.ok {{ background:#16a34a; }}
input, textarea {{ width:100%; border:1px solid var(--line); border-radius:8px; padding:8px 10px; font:inherit; font-size:14px; background:var(--bg); color:var(--ink); resize:vertical; }}
.ref .ro {{ border:1px dashed var(--line); border-radius:8px; padding:8px 10px; color:var(--mut); font-size:14px; }}
details {{ font-size:13px; color:var(--mut); margin:-6px 0 14px; }} summary {{ cursor:pointer; }}
.tabs {{ display:flex; gap:6px; margin:20px 0 4px; border-bottom:1px solid var(--line); }}
.tab {{ border:0; background:none; padding:8px 14px; font:inherit; font-size:14px; color:var(--mut); cursor:pointer; border-bottom:2px solid transparent; margin-bottom:-1px; }}
.tab.on {{ color:var(--acc); border-color:var(--acc); font-weight:600; }} .tab small {{ font-size:11px; }}
.pane {{ display:none; }} .pane.on {{ display:block; }}
.grid {{ display:grid; grid-template-columns:repeat(auto-fill,minmax(280px,1fr)); gap:14px; }}
.once {{ display:grid; grid-template-columns:1fr 220px; gap:16px; align-items:start; }}
figure {{ margin:0; border:1px solid var(--line); border-radius:8px; overflow:hidden; background:var(--bg); }}
figure img {{ display:block; width:100%; }} .once figure img {{ width:64px; margin:12px auto; }}
figcaption {{ padding:6px 10px; font-size:12px; color:var(--mut); }}
.cp {{ display:block; margin-top:6px; width:100%; border:1px solid var(--acc); background:#fff; color:var(--acc); border-radius:6px; padding:4px; font-size:12px; cursor:pointer; }} .cp.ok {{ background:#16a34a; border-color:#16a34a; color:#fff; }}
.steps {{ margin:4px 0 8px; padding-left:20px; font-size:14px; }} kbd {{ font:12px -apple-system,sans-serif; border:1px solid var(--line); border-bottom-width:2px; border-radius:4px; padding:0 5px; background:#fff; }} figcaption b {{ color:var(--ink); }} code {{ font-size:11px; }}
</style></head><body>
<header><b>上架資料包</b><nav>{nav}</nav></header><main>
<p class="hint">內容來自 <code>store/listing.md</code>。改了 listing.md 之後，執行 <code>python3 store/build-kit.py</code> 重新產生這一頁。</p>
{''.join(P)}</main>
<script>
async function put(text) {{
  try {{ await navigator.clipboard.writeText(text); }}
  catch {{ const t = document.createElement('textarea'); t.value = text; document.body.append(t); t.select(); document.execCommand('copy'); t.remove(); }}
}}
function done(b) {{ const old = b.textContent; b.textContent = '已複製'; b.classList.add('ok'); setTimeout(() => {{ b.textContent = old; b.classList.remove('ok'); }}, 1500); }}
document.querySelectorAll('.lab button').forEach(b => b.onclick = async () => {{ await put(document.getElementById(b.dataset.t).value); done(b); }});
document.querySelectorAll('.cp').forEach(b => b.onclick = async () => {{ await put(b.dataset.p); done(b); }});
document.querySelectorAll('.tab').forEach(t => t.onclick = () => {{
  document.querySelectorAll('.tab, .pane').forEach(e => e.classList.toggle('on', e.dataset.l === t.dataset.l));
}});
</script></body></html>'''
open('store/submit-kit.html', 'w', encoding='utf-8').write(page)
print('ok', len(page), 'fields', n)
