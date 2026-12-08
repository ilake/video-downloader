# Chrome Web Store listing — Simplest Video Downloader – m3u8 & DASH to MP4

Copy each part into the matching field of the Chrome Web Store Developer Dashboard.
English first, then 繁體中文, then 日本語. The dashboard keeps one listing per language.

---

## 1. Store listing / 商店資訊 / ストア掲載情報

### Name / 名稱

- en: Simplest Video Downloader – m3u8 & DASH to MP4
- zh-TW: 超簡單影片下載器 – m3u8、DASH 轉 MP4
- ja: かんたん動画ダウンローダー – m3u8・DASH を MP4 に

(The name comes from `_locales/*/messages.json` → `extName`.)

### Short description (max 132 characters) / 簡短說明（最多 132 字元）

- en: Play a video, click Download, get one MP4. Saves HLS (m3u8) and DASH (mpd) streams as a single file.
- zh-TW: 播放影片，按下載，就得到一個 MP4。HLS（m3u8）和 DASH（mpd）串流會自動合成一個檔案。
- ja: 動画を再生してダウンロードを押すだけで MP4 が 1 つ手に入ります。HLS（m3u8）と DASH（mpd）のストリームを 1 つのファイルにまとめます。

(Same text as `extDesc` in `_locales/*/messages.json`. The dashboard takes it from the manifest.)

### Category / 類別

Tools / 工具 / ツール

### Detailed description — English

Simplest Video Downloader saves the video you are watching as one MP4 file. No extra app, no settings.

How to use:
1. Play the video on the page.
2. Click the extension icon.
3. Click Download. The MP4 goes to your Downloads folder.

What it does:
- Finds videos that the page plays: HLS (.m3u8), DASH (.mpd) and plain video files (.mp4 and others).
- Joins all the stream parts into one MP4 file in your browser. No re-encoding, so the quality stays the same.
- Merges video and sound that the site sends as separate streams.
- Lets you pick the quality and edit the file name.
- Downloads several videos at the same time, with progress in the popup.
- Shows a clear message when a video cannot be saved (live streams, encrypted streams), and a Retry button for network errors.
- Shows a warning when the saved file looks shorter than expected.

Privacy:
- Everything happens on your computer. No data is collected or sent anywhere.
- No account, no analytics, no ads.

Limits:
- Does not download from YouTube.
- Does not download DRM-protected or encrypted videos (for example Netflix, Disney+, and other paid services).
- Does not record live streams.
- Only download videos that you have the right to save.

Languages: English, 繁體中文, 简体中文, 日本語.

### 詳細說明 — 繁體中文

超簡單影片下載器把你正在看的影片存成一個 MP4 檔。不用另外裝程式，也不用設定。

使用方式：
1. 在網頁上播放影片。
2. 點擴充功能的圖示。
3. 按「下載」。MP4 會存到你的「下載」資料夾。

功能：
- 找出網頁播放的影片：HLS（.m3u8）、DASH（.mpd），以及一般影片檔（.mp4 等）。
- 在瀏覽器裡把串流的所有片段合成一個 MP4 檔。不重新編碼，畫質不變。
- 網站把畫面和聲音分開傳送時，會自動合在一起。
- 可以選畫質、修改檔名。
- 可以同時下載多部影片，popup 裡會顯示進度。
- 無法下載的影片（直播、加密串流）會清楚說明原因。網路錯誤時有「重試」按鈕。
- 存好的檔案比預期短時，會顯示提醒。

隱私：
- 所有動作都在你的電腦上完成。不收集、不傳送任何資料。
- 不用帳號，沒有分析、沒有廣告。

限制：
- 不下載 YouTube 影片。
- 不下載有 DRM 或加密保護的影片（例如 Netflix、Disney+ 等付費服務）。
- 不錄製直播。
- 請只下載你有權儲存的影片。

支援語言：English、繁體中文、简体中文、日本語。

### 詳細説明 — 日本語

かんたん動画ダウンローダーは、見ている動画を 1 つの MP4 ファイルとして保存します。ほかのアプリも設定も不要です。

使い方：
1. ページで動画を再生します。
2. 拡張機能のアイコンをクリックします。
3. 「ダウンロード」を押します。MP4 が「ダウンロード」フォルダに保存されます。

機能：
- ページが再生する動画を見つけます：HLS（.m3u8）、DASH（.mpd）、通常の動画ファイル（.mp4 など）。
- ストリームのすべての断片を、ブラウザ内で 1 つの MP4 ファイルにまとめます。再エンコードしないので、画質は変わりません。
- サイトが映像と音声を別々に送る場合も、1 つにまとめます。
- 画質を選んだり、ファイル名を変えたりできます。
- 複数の動画を同時にダウンロードでき、ポップアップで進行状況を確認できます。
- 保存できない動画（ライブ配信、暗号化されたストリーム）は理由をはっきり表示します。ネットワークエラーのときは「再試行」ボタンが出ます。
- 保存したファイルが予想より短いときは、注意を表示します。

プライバシー：
- すべての処理はお客様のパソコン上で行われます。データを収集したり送信したりしません。
- アカウント不要。アクセス解析も広告もありません。

制限：
- YouTube からはダウンロードしません。
- DRM や暗号化で保護された動画（Netflix、Disney+ などの有料サービス）はダウンロードしません。
- ライブ配信は録画しません。
- 保存する権利がある動画だけをダウンロードしてください。

対応言語：English、繁體中文、简体中文、日本語。

---

## 2. Privacy practices / 隱私權做法 / プライバシーへの取り組み

### Single purpose / 單一用途

- en: Save videos that the current web page plays as MP4 files on the user's computer.
- zh-TW: 把目前網頁播放的影片存成 MP4 檔，放在使用者的電腦上。
- ja: 現在のページが再生する動画を、MP4 ファイルとしてユーザーのパソコンに保存します。

### Permission justifications / 權限用途說明

**webRequest**
- en: Reads the URL and response headers (content type, size) of requests in the user's tabs, to find the video streams and files that a page plays. It does not block or change requests, and it does not read page content.
- zh-TW: 讀取使用者分頁中請求的網址和回應標頭（內容類型、大小），以找出網頁播放的影片串流和檔案。不封鎖、不修改請求，也不讀取網頁內容。
- ja: ページが再生する動画のストリームやファイルを見つけるため、ユーザーのタブ内のリクエストの URL とレスポンスヘッダー（コンテンツタイプ、サイズ）を読み取ります。リクエストをブロックしたり変更したりせず、ページの内容も読み取りません。

**Host permissions (`<all_urls>`)**
- en: Videos can be on any website, and their streams often come from a separate CDN domain. The extension needs host access to detect video requests on any site, and to download the stream parts with the site's cookies when the user clicks Download.
- zh-TW: 影片可能在任何網站上，串流也常放在另一個 CDN 網域。擴充功能需要主機存取權，才能在任何網站偵測影片請求，並在使用者按下「下載」時，帶著該網站的 Cookie 下載串流片段。
- ja: 動画はどのサイトにもあり、ストリームは別の CDN ドメインから届くことがよくあります。どのサイトでも動画のリクエストを検出し、ユーザーが「ダウンロード」を押したときにそのサイトの Cookie 付きでストリームの断片をダウンロードするため、ホストへのアクセス権が必要です。

**declarativeNetRequestWithHostAccess**
- en: Many video servers refuse requests without the Referer of the page that plays the video. During a download, the extension adds a session rule that sets this Referer, only for the stream's hosts, and removes the rule when the download ends.
- zh-TW: 很多影片伺服器會拒絕沒有帶播放頁面 Referer 的請求。下載期間，擴充功能會加一條工作階段規則來設定這個 Referer，只套用在串流的主機上。下載結束後就移除規則。
- ja: 多くの動画サーバーは、動画を再生するページの Referer がないリクエストを拒否します。ダウンロード中、拡張機能はこの Referer を設定するセッションルールを、ストリームのホストに限って追加し、ダウンロードが終わるとルールを削除します。

**scripting**
- en: When the user opens the popup, the extension runs a short script in the current tab to find the position of the video element. It uses the position to cut the preview picture. The script does not read or change page content.
- zh-TW: 使用者打開 popup 時，擴充功能會在目前分頁執行一段簡短的腳本，找出影片元素的位置，用來裁切預覽圖。這段腳本不讀取也不修改網頁內容。
- ja: ユーザーがポップアップを開いたとき、現在のタブで短いスクリプトを実行し、動画要素の位置を調べます。その位置を使ってプレビュー画像を切り取ります。このスクリプトはページの内容を読み取ったり変更したりしません。

**offscreen**
- en: Downloading and joining hundreds of stream parts into one MP4 takes minutes. An offscreen document does this work, so the download continues after the popup closes.
- zh-TW: 下載數百個串流片段並合成一個 MP4 需要好幾分鐘。這項工作在 offscreen 文件中執行，所以 popup 關閉後下載仍會繼續。
- ja: 数百のストリームの断片をダウンロードして 1 つの MP4 にまとめるには数分かかります。この処理は offscreen ドキュメントで行うため、ポップアップを閉じてもダウンロードは続きます。

**downloads**
- en: Saves the finished MP4 to the user's Downloads folder, shows progress, cancels a download when the user asks, and opens the folder with the saved file.
- zh-TW: 把完成的 MP4 存到使用者的「下載」資料夾、顯示進度、在使用者要求時取消下載，以及打開存放檔案的資料夾。
- ja: 完成した MP4 をユーザーの「ダウンロード」フォルダに保存し、進行状況を表示し、ユーザーの指示でダウンロードを取り消し、保存したファイルのあるフォルダを開きます。

**storage**
- en: Keeps the list of videos found in each tab and the download progress in session storage, so the popup can show them. Session storage is cleared when the browser closes.
- zh-TW: 在工作階段儲存空間中保存每個分頁找到的影片清單和下載進度，讓 popup 可以顯示。瀏覽器關閉時，工作階段儲存空間會清除。
- ja: ポップアップで表示するため、各タブで見つかった動画の一覧とダウンロードの進行状況をセッションストレージに保存します。セッションストレージはブラウザを閉じると消去されます。

### Remote code / 遠端程式碼

- en: No, I am not using remote code. All code is in the extension package.
- zh-TW: 否，沒有使用遠端程式碼。所有程式碼都在擴充功能套件裡。
- ja: いいえ、リモートコードは使用していません。すべてのコードは拡張機能のパッケージに含まれています。

### Data usage / 資料使用

The form asks which user data the extension collects or uses. The extension handles some data only on the user's computer and sends nothing.
Checking more boxes than needed is safe. Checking fewer can lead to a rejection. Suggested answers:

表單會問擴充功能收集或使用哪些使用者資料。擴充功能只在使用者的電腦上處理部分資料，不傳送任何資料。
多勾不會有問題，少勾可能被退件。建議這樣填：

- [x] Web history / 網頁瀏覽記錄 — request URLs in the user's tabs, to find videos. Not stored after the tab closes. / 分頁中請求的網址，用來找出影片。分頁關閉後不保留。
- [x] Website content / 網站內容 — tab title, a screenshot of the visible tab for the preview, and the video data the user chooses to save. / 分頁標題、預覽用的可見範圍截圖，以及使用者選擇儲存的影片資料。
- [ ] All other types / 其他類型 — not used. / 不使用。

Certify all three statements / 三項聲明都勾選：
- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

### Privacy policy URL / 隱私權政策網址

The policy text is in `store/privacy-policy.md`. It needs a public URL.
Publish it on any public page (for example GitHub Pages, a GitHub Gist or Google Sites), then paste the URL.
Replace `[your contact email]` and `[連絡先メールアドレス]` in the policy first.

政策內容在 `store/privacy-policy.md`，需要一個公開網址。
把它放到任何公開頁面（例如 GitHub Pages、GitHub Gist 或 Google 協作平台），再貼上網址。
先把政策裡的 `[你的聯絡 email]` 和 `[連絡先メールアドレス]` 換成你的 email。
