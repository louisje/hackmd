# HackMD / CodiMD 升級工作計畫

更新日期：2026-11-11
工作分支：`feat/security-upgrade`

## 目標與原則

- **最終目標為正式支援 Node.js 26**（開發、CI、建置與正式執行環境一致）；逐步更新老舊相依套件、修補已知安全漏洞，維持現有 Markdown 編輯、登入、檔案上傳與 Helm/Kubernetes 部署功能。
- 每次只處理一個可驗證的套件群組；先建立基準、修改、測試，再進行下一組。避免直接執行 `npm audit fix --force`。
- 區分 production 與 development 相依套件，依可利用性及影響範圍排序；記錄不能修補的問題與替代方案。
- 不改動既有部署配置（PostgreSQL、PVC uploads）除非升級確實需要，變更前先檢查相容性。

## 目前盤點（2026-11-11）

- `package.json`：75 個 dependencies、106 個 devDependencies；Node engines 為 `>=14.0.0 <17.0.0`。
- 本機 Node.js v26.13.0、npm 11.20.0；與 engines 不符，`npm install` 顯示 EBADENGINE 警告。
- 初次 `npm audit`：214 vulnerabilities（25 critical、99 high、72 moderate、18 low），需安裝後重新取得基準並分 production/dev 核對。
- 初次 `npm outdated --depth=0`：76 個回報項目；當時依賴未完整安裝，`current` 欄位缺失，須重跑以取得可靠對照。
- 已執行 `npm install`；須確認安裝退出狀態、lockfile 差異、完整測試及可重現性。

## 待辦補充（2026-11-17）

- [x] **修正 `.nvmrc`**：已改為 `26`，本機以 Node.js 26.13.1 驗證；CI 與 Docker 使用 Node.js 26。

## 安全升級進度（2026-11-18）

- 目前分支：`feat/dependency-security`。Webpack 5、Node.js 26、GHCR 與 Docker 建置已完成前階段遷移。
- 已升級 Less、移除未使用的 jsdom-nogyp、升級 Tedious、替換 Twitter strategy 的 xmldom。
- 以 Puppeteer + 系統 Chromium 取代 markdown-pdf／PhantomJS。保留 sandbox，禁止原始 HTML、JavaScript 與外部資源載入；本機 raster uploads 單張 10 MiB、合計 20 MiB，每 process 最多兩個並行渲染，超量回傳 HTTP 503。
- Docker 與 amd64 OCI seccomp profile 已通過容器 PDF 測試；Helm 支援 Localhost profile。Kubernetes 實際部署、arm64、真實 SQL Server 連線尚未驗證。部署方式見 `deployments/chromium-seccomp.md`。
- 前期驗證紀錄：137 項測試通過；production audit 曾為 45（0 Critical、22 High、17 Moderate、6 Low），完整 audit 曾為 97（0 Critical、60 High、25 Moderate、12 Low）。以下為同日後續更新。
- 已移除舊版 fetch polyfill，升級 validator、cheerio、markdown-it；S3／MinIO 上傳改用 AWS SDK v3；以 `lib/note/metadata.js` 取代舊版 metadata parser。
- Pandoc：移除 `@hackmd/pandoc.js`，改以 `lib/note/pandoc.js` 使用 `execFile` 呼叫系統 Pandoc；Docker runtime 與 CI 安裝路徑已調整；本機 Pandoc 3.13 匯出 smoke test 通過。
- Socket.IO：Server／Client 由 2.2 升至 4.8.4；移除 `ws` 直接依賴與 `passport.socketio`，改用 `lib/realtime/socketAuth.js` 維持 signed cookie／Session Store／Passport 與匿名協作；調整心跳、Map／Set、前端連線錯誤與重連事件。
- 新增 Socket.IO 真實 HTTP 連線整合測試（Cookie 拒絕、匿名與登入 Session、Room 編輯廣播、重連）；完整回歸測試 **147 passing、0 failing**，Lint 與 production build 通過。曾有 1 項 `cleanDanglingUser` 測試因 Socket ID key 型別不一致失敗，已修正。
- **最新 production audit（2026-11-18）**：19（0 Critical、0 High、15 Moderate、4 Low），由今日初始 57（3 Critical、25 High、23 Moderate、6 Low）下降；完整 dev audit 未在本輪重新量測，不應將先前 97 當成最新數字。
- 提交：`2e562f84`、`dd4fca51`、`75eac0bd`、`bf6f5036`、`99cd3ccf`、`f2282888`、`d26e770d`、`dd8b84cb`（另有前期提交）；分支 `feat/dependency-security` **尚未推送**。
- 待驗證：實際瀏覽器多人協作、Session／匿名權限、斷線重連、Kubernetes／Helm 部署、PDF／Pandoc HTTP 端到端、真實 S3／MinIO 與 SQL Server、arm64 runtime；評估剩餘 Moderate／Low。避免直接使用 `npm audit fix --force`。

## 待辦清單（依序推進）

- [ ] **0. 建立基準**：確認 `npm install` 結果、`git diff`、`npm ls`、`npm outdated`、`npm audit --omit=dev` 與完整 audit；記錄 npm scripts、CI、Helm 建置方式；執行現有 lint/test/build 並保存失敗原因。
- [ ] **1. Node.js 26 與建置環境**：以 Node.js 26 為不可變更的升級目標，檢查 webpack 4、Babel、native modules 與 Node 26 的相容性；逐步升級建置鏈，完成測試後將 engines、CI、Docker 基底映像與部署執行環境統一至 Node.js 26。舊版 Node 僅可作為診斷基準，不作為最終方案。
- [ ] **2. 低風險安全修補**：在不跨 major 的前提下更新可修補的直接／間接套件（如 lodash、yaml、jws、html-minifier），逐項測試並重跑 audit。
- [ ] **3. 身分驗證與 Session**：檢查 passport、passport-saml、passport-twitter、xml-crypto/xmldom、express-session、connect-session-sequelize；優先處理簽章驗證與 XML 解析風險，逐種登入方式驗證。
- [ ] **4. HTTP 與安全中介層**：規劃 Express 4→5、Helmet 3→8、body-parser、cookie、csurf 替代方案；驗證 CSRF、Proxy、Cookie、路由與錯誤處理。
- [ ] **5. 即時協作**：Socket.IO 2→4、ws 7→8，檢查前後端協定、連線、同步、重連、權限與相容性。
- [ ] **6. Markdown 呈現**：markdown-it、linkify-it、KaTeX、Mermaid、Vega、markdown-pdf 等；檢查 XSS、HTML sanitization、圖表、公式、匯出與預覽。
- [ ] **7. 資料庫**：Sequelize 5→6、sequelize-cli、pg、mysql2、session store；以 PostgreSQL 為優先，驗證 migrations、Model 與資料存取。
- [ ] **8. 雲端儲存與上傳**：評估舊版 azure-storage、minio、檔案類型辨識、S3 與本機 uploads；維持現有 PVC 路徑與資料相容性。
- [ ] **9. 淘汰套件**：評估 request→fetch/HTTP client、shortid→nanoid/uuid、其他已封存或不再維護套件；逐一替換呼叫端。
- [ ] **10. 整合驗證與收尾**：完整測試、lint、production build、Helm 部署、資料庫連線、登入、編輯、協作、上傳、匯出；重跑 audit 並記錄殘餘風險。

## 第 0 階段執行紀錄（2026-11-11）

- 已執行 npm install；npm ls --depth=0 未回報 missing/invalid，但不能據此認定安裝完整。
- npm run jsonlint 通過。
- 初次 lint/build 因 node_modules/.bin 不存在而無法啟動。
- npm rebuild --bin-links 建立了 .bin，但執行安裝腳本時發生 MODULE_NOT_FOUND（@hackmd/pandoc.js → pump）。
- 再次執行 lint/build 仍發生 MODULE_NOT_FOUND（inflight/glob 與 cross-env/which 依賴鏈）。
- 後續於 Primary Session 執行 `npm ci --ignore-scripts --no-audit --no-fund --loglevel=error` 成功：added 2257 packages in 1m。
- Node.js v26.13.0：`npm run lint` 通過、`npm run jsonlint` 通過、`npm run coverage:ci` 通過（129 passing，Exit 0）。
- `npm run build` 失敗（Exit 1）：Webpack 4 的 `createHash` 在 Node.js 26／OpenSSL 報 `ERR_OSSL_EVP_UNSUPPORTED`。
- 下一步：優先盤點 webpack 設定、loader/plugin，將建置鏈升級至可正式支援 Node.js 26 的版本；不以 `--openssl-legacy-provider` 作為正式解法。
- 測試時出現 domain 與 sessionSecret 未設定警告，屬測試環境設定，後續部署驗證時需確認。

## Webpack 5 遷移盤點（2026-11-11）

- 現有版本：webpack 4.39、webpack-cli 3、webpack-merge 4；production build 因 MD4/OpenSSL `ERR_OSSL_EVP_UNSUPPORTED` 失敗。
- `webpack.prod.js` 使用舊 CLI 旗標 `--display errors-only -p`、`optimize-css-assets-webpack-plugin`；須改用 Webpack 5 CLI 與 CSS minimizer。
- `webpack.dev.js` 使用已過時的 `cheap-module-eval-source-map`，須改成新版支援的 devtool。
- `webpack.common.js` 使用 `copy-webpack-plugin` 陣列式建構子、舊版 `html-webpack-plugin`、`mini-css-extract-plugin`；須更新設定 API。
- `webpack.common.js` 含大量內嵌 `script-loader!`、`imports-loader?`、`expose-loader?` 語法；升級後逐項檢查模組載入與全域變數暴露。
- CSS/Sass/Less、字型與圖片使用舊版 css-loader、less-loader、file-loader、url-loader；優先維持輸出相容，再考慮遷移至 Webpack 5 asset modules。
- `webpack.common.js` 的 `node: { fs: "empty", os: "empty" }` 是 Webpack 4 設定，Webpack 5 須改成 `resolve.fallback` 或明確排除。
- 有兩組 webpack config（主程式及 `webpack.htmlexport.js`），須同時驗證 HTML 匯出。
- 遷移步驟：先調整 webpack/cli/merge 與必要 plugin/loader → 修正 config schema → 執行 build → 修正模組相容性 → 執行 lint、129 項測試、HTML 匯出及前端人工驗證。

## 每階段完成條件

1. 記錄修改前後版本與原因，以及必要的程式碼調整。
2. 對應測試與 build 成功；無法驗證的部分明確列出。
3. 更新本文件的勾選狀態、剩餘問題及下一步；每個階段單獨提交，經確認再推進。

## 注意事項

- `npm outdated` 的 wanted/latest 不等於已安裝 current；須以重新安裝後結果為準。
- audit 的數量不代表可利用漏洞數；必須確認實際使用路徑與部署環境。
- 不能為了降低 audit 數字而任意降級主要功能套件或採用破壞性 `--force`。

## Webpack 5 建置驗證（2026-11-11）

- 已升級 Webpack 5、webpack-cli 6、webpack-merge 6，以及相容的 HTML/CSS/loader/plugin；更新 production/dev 設定與舊式 inline loader 語法。
- 修復 resolve.alias 被覆蓋問題，並補上 path-browserify、util 的 resolve.fallback。
- Node.js 26.13.0 執行 `env -u DEBUG npm run build`：Exit 0（production build 成功）。
- `env -u DEBUG npm run lint`：Exit 0。
- `env -u DEBUG npm run coverage:ci`：Exit 0，129 passing。
- 尚未驗證獨立 `webpack.htmlexport.js`、瀏覽器實際執行、CI／Docker／Helm 的 Node.js 26 一致性；第 1 階段尚未完全完成。
- npm install 使用 `--legacy-peer-deps`，後續須消除舊版相依套件的 peer dependency 衝突，並檢查安裝腳本核准狀態。

## Native k0s AMD64 接續（2026-12-28）

- 開發環境遷至 opengpts 原 Native k0s 測試部署，HackMD `f799f3aa`、CLI `a3ab57f3` 為接續基線。Oracle ARM64 DB/PVC/OCI 已保全，退役舊 Kind；OCI SHA 4/4 相符，候選驗證 JSON 格式錯誤仍保留，不視為正式簽署。
- `k8s/native/test-offline.sh` 通過（約 8.5 秒）；AMD64 Node base manifest 已核對，尚無新 AMD64 archive/SBOM 或實際建置。先補固定架構 base、Pandoc 3.8.2 AMD64、npm lock/cache、runtime apt 版本與 hash；修正 ARM64 硬編碼及 inventory/preflight，僅本機不 push。正式簽署與對外交付仍未驗收。
- Louis 13:05 核准只重建原 `codimd` 測試資料庫和其專用 uploads。保留共享 PostgreSQL server/role、其他資料庫、歷史 snapshots/O7 PVC、原服務入口與 Helm release。候選驗證與安全設定通過才進行切換；清空後舊資料不可透過 Helm rollback 恢復。
- 任務目前仍唯讀，未建置、未安裝 seccomp、未匯入 containerd、未切換部署、未變更資料。
- 14:10：任務已於原 opengpts checkout 取得可寫能力。平台通用 Dockerfile / ignore / inventory、CLI preflight 已有 diff；新增 `offline-build-preflight-platform.test.js` 5/5 PASS（synthetic Docker inspect，非真實映像）。涵蓋 AMD64/ARM64/舊 ARM64 與錯 architecture、SHA、digest。inventory 專項、controller 本機 OCI 與真實離線輸入／建置仍待完成，不變更部署。
- 14:13：inventory 平台契約 4/4 synthetic PASS / exit 0：AMD64/ARM64 inventory 及 SBOM Pandoc SHA、legacy ARM64、錯誤架構與 SHA、AMD64 缺架構 fail closed；修正 fixture 的 stdout/stderr 分離。連同 preflight 5/5，平台契約合成驗收 9/9，非真實映像。接續 controller 無 push 本機 OCI。
- 14:52：Controller 無 push 本機 OCI 與離線輸入整合 synthetic 23/23 PASS（local OCI 6、offline manifest 12、installed package 5）。local 只使用 unix socket、private output/input、reviewed clean HEAD、受控 .deb staging 並二次 SHA/metadata、offline Dockerfile network=none、安裝後版本/架構/狀態與 PG17 核對；原 release plan 保留。合併先前平台 9/9，需再核對既有相關回歸、真實 AMD64 輸入及建置。未推送或部署。
- 15:04：平台/輸入 gate 收尾：registry manifest digest 與 config image ID 分開核對，ARM64 原預設/AMD64 clean Dockerfile，Pandoc 真實包 Package/Version/Arch/SHA、archive/cache/node_modules containment 與 parent symlink escape 拒絕。最終 platform preflight 12/12、inventory 6/6、controller 23/23（6+12+5）synthetic PASS，共41項；既有 delivery/preflight 24/24、Native offline exit0 先前通過。尚無真實 AMD64 輸入、candidate或部署驗收，等待審核提交。

- 16:00 AMD64 真實離線建置完成：來源 pins HackMD 96c0cf77、CLI 7d1c9d73，Node 26 bookworm AMD64 manifest a5ad957c.../config 91bda33f...、Pandoc 3.8.2 官方資產 SHA bf9cfea4... 核對（inventory 信任仍未驗證）、npm lock SHA 5a06173e...／1981 packages offline、114 app runtime deb、6 controller deb/PG17 pg_dump 驗證。app linux/amd64 UID1500、Chromium156、Pandoc3.8.2 smoke；SBOM 2624 components。兩 OCI 本機 archive；app SHA e44ecb77114686a42f3ce9b08f1d8540cc90346535431e6dd2eba13338fafd35、manifest sha256:a06949ae119879cf78bcaf1b853f8ff82c955e2825a48a95e16e4c667e09eb1b；controller SHA 1a2b51e6a34a434b253673bf7180cb68fa5ddfcc87bec12a02e167deb191d668、manifest sha256:fca40ff57d84c04be658253396c7df07578e2d5f268d42a29936bbef45d3ff7d。inventory/SBOM SHA 6c115cecfc0d7dee03805a823916560f1af3b0af50022ec4108d45ade55b8d28 / 0e6efd8a28d734959e78376095d04ec7cac13038268ea7750f1b40ac72e0153d。首次 app build 因 staging 路徑不符失敗、修正後成功；未推送、未匯入 k0s、未部署。磁碟 56GiB、RAM available 27GiB。尚待獨立 OCI 全 layer 與 config 來源對照、安全 output mode、實際 PDF sandbox、controller base/CLI runtime、安全部署預檢，正式 release signature/provenance 不宣稱驗證。

- 16:31 OCI 與安全 PDF 驗收完成：App 13 layers、Controller 16 layers 的 manifest/config/compressed SHA/size、解壓 diff_ids 全通過；evidence candidate-verification-evidence.json SHA 7739a28f74f18ab9559612dfd0afbc9a2b43348c66f95f8f913dc458b0e9dab5。App Docker→OCI config bytes/digest 不同，rootfs 13 diff_ids 與主要 runtime config 一致；Controller 原 tar 保留，0700 staging 下普通使用者 0600 copy 同 SHA。App UID1500、read-only root、drop ALL、no-new-privileges、network none、owner-only tmp，在 AMD64 Localhost seccomp 下實際 lib/note/pdf.js renderPDF 產生12730 bytes %PDF-；Chromium PID/network namespaces、Seccomp-BPF 啟用，未關 sandbox。Controller UID/GID1500、CLI --help exit0，但 pinned base 仍為 live snapshot-1444a8c2 (sha256:1138e715...)，非新 App candidate；待確定相容與配對邊界。現有 Native k0s Default/codimd revision6、Deployment UID c21d26c0-e762-4f88-ba0e-cac0ab4714e6、1/1 Ready、NodePort31012、DB codimd OID16474、active uploads 約354MB；其他22 DB 不動。Localhost seccomp 尚未裝，待 sudo；profile SHA c61745ee11a729b271a9fd5bb2ea1ba8faeafcf346b16418f91b684ca13683b7。未匯入/切換/資料重建；無正式簽署或發行，約55GiB free/27GiB available。

- 16:44 Controller 配對審查完成：舊 live base sha256:1138e715... 與新 App 96c0cf77 的 30 migration SHA 全一致，CLI 依賴17 app helper中16 SHA 一致；唯一 writeFenceOperator.js 差異為新版本收窄 recoverRotationNote，CLI 使用的 rotation 路徑兩者一致；Sequelize6.37.8、pg8.8.0、diff-match-patch1.1.3、Winston3.8.2一致。現有 controller 可保留舊基底，無須重建；實際新 CLI/舊 base 配對 E2E 仍在原測試部署驗收時確認。已核對 K0s 原 Deployment/Service/PVC/Secret refs、Recreate 及 rollback 邊界。16:47 Primary sudo -v 已請 Louis 輸入密碼，接續本機 profile 安裝及 OCI import（候選完整鑑別）；未變更正式測試資料或部署。

- 17:00 Native k0s 節點 gate完成：Louis 16:54 sudo 通過；seccomp/hackmd/chromium.json root:root 0644、SHA c61745ee11a729b271a9fd5bb2ea1ba8faeafcf346b16418f91b684ca13683b7；原候選 archive SHA 再核對，App/Controller k0s ctr --namespace k8s.io import/unpack exit0，App 10.78.26.223:31350/hackmd@sha256:a06949ae119879cf78bcaf1b853f8ff82c955e2825a48a95e16e4c667e09eb1b、Controller 10.78.26.223:31350/hackmd-snapshot-controller@sha256:fca40ff57d84c04be658253396c7df07578e2d5f268d42a29936bbef45d3ff7d 均查到相符 manifest，Controller index tag 另指 9a90ffd...；無 push。原 codimd-codimd 舊 snapshot-1444a8c2 1/1 Ready，磁碟48GiB，未切換 Deployment/DB/PVC。接續精確 cutover dry-run、權限／writable paths、DB/PVC reset 範圍與 rollback 預檢。

- 17:23 Native k0s cutover 預檢通過 server-side dry-run（CAS UID c21d26c0-e762-4f88-ba0e-cac0ab4714e6 / generation21 / replicas1 / old image snapshot-1444a8c2；dry-run generation22 未寫回）。同 Deployment 保留 Secret refs、uploads/write-fence volume、ports/readiness；app digest Never、UID/GID1500、drop ALL、read-only root、allowPrivilegeEscalation=false、Localhost seccomp、1Gi memory emptyDir、非root init 建 /tmp/hackmd-private 0700、TMPDIR 指定；實機 tmpfs 權限/峰值仍待驗。Chart 無 tmp volume/init 欄位，直接 patch 會與 Helm rev6 不一致，後續 upgrade 須保存或補 chart；不宣稱持久 Helm 安裝契約。DB current_database codimd OID16474 owner asuscloud，19 public relations、30 migrations SHA 一致，當次其他 session 0；reset 前停止全部 writers 並再次由同 connection 核對。active PVC codimd-uploads UID f253330a-2af2-47c0-8d24-1da93a1601c3、Retain PV codimd-codimd-uploads UID 1aca28ce-be03-43af-8848-16098b801e5f，hostPath /Volumes/nfsshare/asus-paas-2/codimd/codimd（354MB / 3324 files；1000:1000 mode775 ACL user1500:rwx；無 nested mount，保留目錄／ACL／PVC/PV）。僅清 active 子項、重建同 DB public schema，保留 DB OID/owner 與其他22 DB；app rollback 不復原已清資料，filesystem 與 DB 不能跨資源交易。先保存 private rollback evidence，停止舊 App/確認零未知 writers，再按 exact guard 執行；異常 fail closed，未執行任何 real patch/stop/reset。此回合 sandbox read-only，已回報 Louis；待合法可寫環境恢復後接續。

- 19:16（臺北）暫停開發檢查點：Louis 核准目前成果收尾、提交與推送，暫停開發，不結案。App 來源 96c0cf77、Controller 來源 7d1c9d73 候選 OCI 及安全 PDF、k0s 節點匯入／seccomp、server-side dry-run 已通過；19:12 新回合仍唯讀，未保存 rollback 或停機、切換、重建資料。19:14 live generation21、舊 snapshot-1444a8c2、1/1 Ready；保留兩 OCI、原資料及既有 k0s 服務。下次先核對合法可寫權限、私有無 Secret 值 rollback、精確 CAS 與零未知 writer；只重建獲授權 codimd 測試 DB/public schema 及 active uploads 子項，其他 DB/PVC/namespace 不動，實際 Pod/PDF/CLI E2E 待驗收。未推 OCI、未正式發行。

- 2026-12-29 Native k0s AMD64 測試部署切換 PASS：在明確限定的測試資料範圍內完成 CAS、舊工作負載停止、資料重建與既有資源身分／權限保留；候選 App 1/1 Ready、30 migrations、HTTP、附件及沙箱化 PDF 實機驗收通過。正式服務資源未擴大修改，Helm 持久化與完整原地還原仍待驗。

- 2026-12-29 Native k0s 配對 CLI export、獨立 archive 完整性與 in-place restore plan PASS；未變更既有匿名存取政策。N1 唯讀目標／Job Store 契約、N2 獨立復原點／持久 Journal CAS／受控 writer 與 capture-target 綁定已完成離線驗收；未啟用實機 restore writer 或建立信任資源。N3 一次性授權設計後續。詳細測試部署身分及證據保留於私有驗收紀錄。
