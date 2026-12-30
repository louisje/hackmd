# HackMD 開發接續

目前暫停於 CLI N4.1 之前；本體沒有獨立立即實作工項。接續入口為 ~/projects/hackmd-cli/NOTE.md。

- 基線：feat/snapshot-write-drain，95e133c4；AMD64 測試部署的 App 來源 96c0cf77、Controller 來源 7d1c9d73。部署與驗收歷史見 Git 95e133c4 及 CLI 的 docs/native-k0s-inplace-runtime-roadmap.md。
- 保留既有測試部署、映像、資料及回退資源；N5 前不得擅自替換或清理。候選與驗收資源詳見 CLI 持久文件及私有 ~/.local/state/hackmd-cutover/。
- 不修改正式服務、不擴大資料範圍；實機信任配置、writer、restore 分別取得核准。
- Chromium 安全部署契約見 deployments/chromium-seccomp.md；不得為通過測試而降低 sandbox。
