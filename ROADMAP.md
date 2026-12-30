# HackMD 開發路線圖

僅追蹤已規劃的未完成工作。跨專案 Native k0s 原地還原以 hackmd-cli 的 ROADMAP.md 為主，不重複維護階段清單。

## Native k0s 部署整合

- [ ] N4.1～N4.3：依 CLI 實機整合需求提供 App、write fence/drain、reopen 與附件/PDF 相容性支援；僅在發現實際缺陷時修改本體。
- [ ] N5：將已驗證的 App/Controller 映像、Helm 安全配置與部署契約持久化，消除部署漂移，驗證安裝、升級及回退。

正式對外發行不在本工項範圍。

歷史相依套件安全升級與非本次範圍的平台／外部服務驗收缺口見 Git 95e133c4 的 NOTE.md；未重新核定期程，不列入現行待辦，亦不宣稱已驗收。
