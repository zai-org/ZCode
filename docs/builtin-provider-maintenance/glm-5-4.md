# GLM-5.4 配置与受限环境演练

## 范围与依据

维护者确认 GLM-5.4 的配置与 GLM-5.3-Flash 相同，只有上下文例外：revision 49 起，所有匹配 `.*glm-5\.4.*` 的型号（含三方入口带前缀的 ID）上下文为 500,000；输出上限、输入格式与思考档位仍继承 GLM 前缀规则。本轮先覆盖智谱入口，不新增协议适配。GLM-5 家族通用规则随最新主力版本更新，已知旧型号用专属规则保留有效配置，具体字段见[配置规范](./configuration.md#家族通用规则跟随最新主力版本)。三方入口仅继承通用规则与既有站点限制，不新增模板成员；例外是 2026-12-04 起按聚合入口处理的 TokenHub，加入 `glm-5.4` 等第三方主力型号，见[TokenHub 规格](./tokenhub-aggregator.md)。

| 入口                                                   | 本轮行为                                                                         |
| ------------------------------------------------------ | -------------------------------------------------------------------------------- |
| BigModel、Z.ai 手动 Coding Plan，共 2 个模板           | GLM-5.4 加到列表首位并默认启用                                                   |
| BigModel、Z.ai 按量 API，共 2 个模板                   | revision 48 曾撤下；revision 49 经维护者确认恢复，GLM-5.4 加到列表首位并默认启用 |
| BigModel、Z.ai 个人与团队 Coding Plan，共 4 个账号入口 | GLM-5.4 加到列表首位并默认启用                                                   |
| BigModel、Z.ai 闲时任务，共 2 个账号入口               | revision 48 起不列 GLM-5.4，也没有该入口的精确启用规则，首位为 GLM-5.3           |
| BigModel、Z.ai Start Plan，共 2 个账号入口             | 加入内置基线并默认启用；最终成员由服务端权益名单覆盖，不以客户端配置授予权限     |
| BigModel、Z.ai Highspeed，共 2 个账号入口              | 完全不改：成员、启停、地址、路由代码和现有模型有效配置保持原样，不加入 GLM-5.4   |

GLM-5.4 使用正式请求 ID `GLM-5.4`；普通 API、Messages、地区与套餐入口各自验证，不以某个入口成功代表其他入口。默认启用不覆盖个人显式配置，也不强制切换现有会话。旧模型不删、不停用。Highspeed 的服务端行为由维护者确认，本轮不修订其路由契约或将其作为阻塞项。

官方模型规范 ID 清单同步增加 `GLM-5.4`，供 Start Plan 权益响应大小写归一与既有 telemetry 白名单使用；不改通用 Registry 身份比较，不重写三方原始请求 ID。纯动态配置不会给旧客户端补上这项代码，旧客户端投放前需核对服务端返回的 ID 与最终选择行为。

## 模型列表与服务端职责

```mermaid
flowchart LR
    B[内置配置与个人覆盖] --> C[普通 API / Coding Plan 模型目录]
    B --> O[闲时模型目录]
    E[账号套餐资格] --> O
    S[Start Plan 服务端权益模型名单] --> P[覆盖 Start Plan 内置成员]
    O --> T[取号 / 排队：不传模型名]
    T --> I[闲时推理请求：使用所选目录型号]
```

闲时入口没有 Start Plan 那种服务端模型名单覆盖。客户端负责目录与请求配置；revision 48 的闲时目录只列 GLM-5.3 和 GLM-5.3-Flash。Start Plan 需确认权益响应包含准确 ID。普通 Coding Plan 支持不能代替这两项检查。

## 配置与测试材料

正式 JSON 为唯一编辑源，执行 `pnpm provider:config:sync-test` 生成测试 JSON。两份文件共用 revision，但 hash 不同。当前候选 revision 49；正式上线前重新核对是否被其他内容占用。

- [Provider 示例](../../config/provider/regression/providers.glm54.example.json)：2 个手动 Coding Plan 与 2 个按量 API Key 入口，无密钥，引用正式内置配置。测试生成脚本只替换账号地址，手动模板仍默认指向正式供应商；本轮按维护者最新要求使用正式入口，复制到私有目录后核对入口并填入对应凭据。
- [测试清单](../../config/provider/regression/test-list.glm54.json)：只测试 GLM-5.4，1 pass，自动按 property / option 展开适用用例。三档思考复用同一道架构题，无额外输出预算；图片、视频、PDF 使用固定无敏感素材。
- 原执行器只接受 API Key Provider。账号、Start Plan、闲时的资格、目录和动态凭据要在登录后的真实 App 检查，不能用手动 Key 替代并宣称账号链路通过。

执行入口沿用产品测试工具，不另写上游 API 客户端：

```sh
pnpm provider:regression --providers /private/providers.json --list config/provider/regression/test-list.glm54.json --output /private/reports/glm54 --dry-run
pnpm provider:regression --providers /private/providers.json --list config/provider/regression/test-list.glm54.json --output /private/reports/glm54
pnpm provider:regression:report --input /private/reports/glm54/<run-id>/report.json
```

运行前确认私有 Provider 文件的 `builtinFile` 指向本轮候选；清单中的素材路径相对清单所在目录。缺 Key、缺素材和服务端未开放均明确记为未测，不能当作成功。执行时持续保存 JSON，结束后生成离线 HTML；不要把报告作为公网附件上传。

## 演练隔离与验收

配置、日志、报告、含配置安装包均仅留在本地或访问受限网络。内部 MR 用于审查，不代表允许上传公网、开放正式灰度或合并后自动发布。不得执行公网 CDN / OSS 上传、sandbox 发布或开源同步。测试标记不是网络隔离措施。

```mermaid
sequenceDiagram
    participant F as 受限文件服务
    participant C as 测试控制面
    participant A as 演练客户端
    C-->>A: builtin_provider_config_json 的内网地址
    A->>F: 下载完整 Release（不带账号凭据）
    A->>A: Decoder 校验并采用较高 revision
    A->>A: 检查目录、有效配置与新建会话请求
```

第二跳下载不携带登录凭据、不跟随跳转，文件服务依靠网络访问限制，不使用需要网页登录的链接。控制面只向指定演练设备/版本投放，不能把受限 URL 发给全部客户端。维护者随后确认取消测试环境投放和演练，允许正式 API 真实验证。本轮不改测试或正式控制面；测试配置仅执行派生一致性检查。上述流程保留需要演练动态投放时的步骤，不表示本轮已经执行。

检查清单：新增模板实例、已有继承实例、个人覆盖、大小写和带前缀型号、各协议思考参数；普通账号切换、Start Plan 权益名单、闲时创建与执行；Highspeed 两入口原样保留。会话、附件与工具复用 ZCode 执行链，各思考档位只跑一次。输出报告区分静态检查、回环演练、真实上游和真实 App。

## 正式上线与回退

上线前逐项记录：服务端各入口开通结果；目标客户端/平台兼容证据；源 commit、正式/测试 revision 与 SHA-256；受限演练报告；正式上传与控制面执行人、灰度设备/版本、时间和前一配置指针。先确认服务端就绪，再上传新的正式版本化 URL，下载比对后切灰度指针，核验客户端实际 Active revision 和请求，再扩大范围。

成功刷新默认有一小时下载间隔，不承诺切指针后立即生效。当前执行中的 Model 不原地更新，验证使用新建执行。回退以更高 revision 发布已验证的旧行为；仅指回旧 URL 不能让已升级客户端降级。回退演练使用隔离缓存，不污染用户日常数据。

## 本轮结果

2026-12-02：线上正式控制面对 3.19.1、4.1.0（darwin-aarch64）及 4.1.2（darwin / windows / linux）均下发 `zcode-builtin-production-4135.json`，内容与此前未合入 staging 的 revision 48 候选分支逐字段一致。revision 49 先合入这份 48，再新增 GLM-5.4 上下文 500,000 规则，并按维护者确认恢复 Z.ai / BigModel 按量 API 模板的 GLM-5.4 成员与默认启用（与 revision 47 的这两个模板逐字段相同；闲时仍不列入）。与线上 48 相比，结构上只多这条规则、两个模板首位的 GLM-5.4 及其两条精确启用规则；逐个解析 345 个已有（入口 × 模型）时只有 8 个 GLM-5.4 的上下文由 1,000,000 变为 500,000，两个新成员解析为启用、500,000 上下文、128,000 输出与 low/high/max。正则在内置目录中只命中 `GLM-5.4`。配置专项与派生检查共 18 项通过；未发起真实模型请求。

2026-11-23：正式版 3.19.1 的白名单设备已采用 revision 47。revision 48 在正式和测试目录各撤下 4 个 GLM-5.4 成员及对应的 4 条精确启用规则。配置专项与测试配置派生检查共通过 18 项。新的无密钥清单只选 2 个手动 Coding Plan 入口，预览展开 28 行，其中 24 项适用、4 项不适用。本轮未发起真实模型请求。

2026-11-12：正式 BigModel Coding Plan 使用已有团队套餐 Key，经仓库原有会话执行链只调用一次 `TEXT-001`。HTTP 400，业务码 `1211`，返回“模型不存在，请检查模型代码”；请求 ID `2026111220435208c08f1755004af8`。此证据仅覆盖该入口和凭据，未归因为客户端配置错误，也不代表其他入口均不可用。未继续向同入口重复发送其余能力用例，须服务端确认模型 ID 与开通状态后再执行剩余清单。JSON、Markdown、HTML 报告已留在受限环境，没有公网附件。

revision 47 的无密钥预览覆盖 4 个模板，展开 56 行：44 项适用但未执行，12 项不适用；每个模板包括 3 个思考档位。视频素材是 4 秒先红后蓝的无声色块，自动观察 `blue` 标记，顺序需结合回答复核，不用文件名提示答案。账号、Start Plan 和闲时的真实 App 链路未测；不能用手动 Key 冒烟代替。

revision 47 的配置专项覆盖两环境 12 个新增成员、与 Flash 有效配置相等、Highspeed 原成员/规则不变、三方无新增成员及官方 ID 归一；修改前成员与归一断言失败，修改后通过。既有目录 391 组有效配置对比不变，72 组新型号 Option Map 对比通过。复现命令：`node --test scripts/test/builtin-provider-glm54-config.test.mjs scripts/test/sync-test-builtin-provider-config.test.mjs`。

工程检查：配置与派生脚本专项 14 项通过；架构测试 61 项通过；lint 无错误；完整类型检查在专用开发节点通过。受影响工程测试首次因本地 adapters 构建产物过旧出现 1 项失败，重建后对应文件 3 项全部通过。未执行桌面或手机 E2E，不能据此宣称真实 App 链路验收通过。

真实 API 和账号 App 验证在缺少凭据、权益或证据时保留为待完成；测试控制面投放已按维护者要求取消，不阻止内部 MR 审查，也不表示可以正式上线。
