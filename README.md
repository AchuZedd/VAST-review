# VAST 点评（北上深杭四工区 · 飞书 H5 + 多维表格全员共享版）

一个只服务「少吃一顿雷」的午饭决策工具：按场景、人均、距离筛一圈，摇出今天吃哪家，吃完回来评一句、传张照片。

- **前端**：[vast-dianping-h5.html](vast-dianping-h5.html)（内置四工区 492 家纯正餐/快餐/粉面门店，未配后端时自动降级本地 `localStorage`，配好环境变量后自动开启**飞书免登 + 多维表格全员共享**）
- **Serverless 接口（Vercel）**：
  - `api/auth.js`：飞书网页 OAuth / 客户端静默免登
  - `api/reviews.js`：读写飞书多维表格「同事评价」与「店铺库」增量门店、上传实拍照片附件
  - `api/photo.js`：飞书多维表格附件图片安全代理与全球边缘永久缓存
  - `api/jsapi-config.js`：飞书 H5 JSAPI 鉴权签名（jsapi_ticket + sha1），用于原生加速度计
- **摇一摇**：飞书手机 App 内通过 `h5sdk.config` 鉴权后自动开启原生加速度计（`startAccelerometer` / `onAccelerometerChange`），进页面直接摇、无需点击授权；普通浏览器保留「摇一摇」按钮手动开启（iOS 需点击授权），飞书桌面端用「摇」按钮。JSAPI 鉴权要求飞书后台网页应用域名与实际访问域名一致。

## 已收录四大工区（已剔除咖啡奶茶甜品）

| 工区代码 | 顶部切换名称 | 工区中心地址 | 在库餐饮数 |
| :--- | :--- | :--- | :---: |
| `hz` | **杭州 · 联慧科创** | 杭州市滨江区西兴街道联慧街88号 联慧科创中心 | **143 家** |
| `sh` | **上海 · 静安中心** | 上海市静安区山西北路259弄3号楼 鄂尔多斯静安中心 | **145 家** |
| `sz` | **深圳 · 清华研究院** | 深圳市南山区高新南九道39号 深圳清华大学研究院新大楼 | **127 家** |
| `bj` | **北京 · 清华同方** | 北京市海淀区五道口王庄路1号 清华同方科技广场 | **77 家** |

支持 URL 参数直达指定工区：`?area=hz`、`?area=sh`、`?area=sz`、`?area=bj`。

## 部署上线步骤（Vercel + 飞书网页应用）

### 1. 创建飞书应用与空白多维表格
1. 打开 [飞书开放平台](https://open.feishu.cn/app) 新建企业自建应用，添加 **「网页应用」** 能力。
2. 在 **「权限管理」** 开通：`bitable:app`、`drive:drive`（或 `drive:file:upload`）、`contact:user.base:readonly`。
3. 新建一个空白飞书多维表格，点击右上角 `...` → `更多` → `添加文档应用`，将该自建应用添加为 **可管理**。

### 2. 一键初始化多维表格并生成环境变量
```bash
python3 init_bitable.py \
  --app-id "cli_xxxx" \
  --app-secret "xxxx" \
  --url "https://xxx.feishu.cn/base/xxxx"
```
脚本会自动建好「同事评价」与「店铺库」两张表、导入 492 家门店，并打印出 5 个 Vercel 环境变量。

可选开启「外卖榜」：在多维表格里维护一张外卖榜单表（字段：工区 / 店名 / 品类 / 场景 / 标签 / 人均 / 推荐评分 / 评分依据），把它的 table_id 配成环境变量 `BITABLE_WM_TABLE_ID`，部署后榜单页即单独展示外卖推荐榜。

打开速度优化（Cloudflare Pages 版已内置）：
- `functions/api/reviews.js`：三张多维表格（评价 / 店铺库 / 外卖榜）并行读取，并用 Workers Cache API 做边缘缓存——60 秒内直接回缓存，超过后先回旧数据、后台静默刷新，提交评价成功会自动清缓存。排查数据刷新问题时可加 `?refresh=1` 绕过缓存。
- `functions/api/photo.js`：实拍图首次下载后写入边缘缓存，同节点同事不再逐张回源飞书。
- 根目录 `_headers`：静态 HTML 允许浏览器缓存 5 分钟，重复打开零网络请求；前端更新最迟 5 分钟内生效。
- 前端 `initCloudAndAuth`：云端数据拉取与 `/api/auth` 并行发起，不再串行等待。

本地预览（`node server.js`）默认与线上共用同一份多维表格：未配置 `.env.local` 时，`/api/auth`、`/api/reviews`、`/api/photo` 的读写都会转发到 `https://vast-review.pages.dev`，本地提交的评价直接写入线上表格；如需联调尚未部署的新接口，把线上同一组飞书环境变量填进 `.env.local`，即自动切换为本地函数直连。可用 `VASTDP_REMOTE_API_BASE` 覆盖转发目标。

### 3. 部署到 Vercel 并配置回飞书后台
1. 将本仓库推送到你的 GitHub，在 [Vercel](https://vercel.com/new) 导入该仓库，填入第 2 步输出的 5 个环境变量后点击 **Deploy**。
2. 拿到 `https://你的项目.vercel.app` 域名后，回到飞书应用后台：
   - **应用能力 → 网页应用**：桌面端主页与移动端主页均填 `https://你的项目.vercel.app/`
   - **安全设置 → 重定向 URL**：添加 `https://你的项目.vercel.app/`（或带具体路径）
3. 在 **版本管理与发布** 中创建版本并发布即可全员使用。
