# 2s.io SDK（简体中文）

[English](./README.md) · **简体中文** · 中文文档：<https://2s.io/zh>

**[2s.io](https://2s.io) 的客户端 SDK 与 MCP 服务。2s 是面向 AI 智能体的按次付费 API：580 多个接口，一次调用付一次费，涵盖权威数据查询、AI 模型网关和智能体基础设施（存储、队列、定时任务、监听器）。无需注册，无需 API Key。**

> 本文是英文 README 的中文译本，内容以[英文原文](./README.md)为准。

| 语言 | 包 | 安装 | 状态 |
|---|---|---|---|
| TypeScript / Node | [`@2sio/sdk`](./packages/2s-sdk) | `npm install @2sio/sdk` | ✅ |
| MCP 服务 | [`@2sio/mcp`](./packages/2s-mcp) | `npx -y @2sio/mcp` | ✅ |
| Python | [`2sio`](./packages/python) | `pip install 2sio` | ✅ |
| LangChain | [`langchain-twosio`](./packages/python-langchain) | `pip install langchain-twosio` | ✅ |
| LlamaIndex | [`llama-index-tools-twosio`](./packages/python-llamaindex) | `pip install llama-index-tools-twosio` | ✅ |
| Go / Rust | [`packages/go`](./packages/go)、[`packages/rust`](./packages/rust) | — | 🚧 暂不支持自动付款 |

国内网络较慢时可使用镜像：

```bash
npm install @2sio/sdk --registry=https://registry.npmmirror.com
pip install 2sio -i https://pypi.tuna.tsinghua.edu.cn/simple
```

## 先免费试用（不需要钱包）

多数接口每小时可免费调用一次，在地址后加 `trial=1` 即可：

```bash
curl "https://2s.io/api/chinese/workday?date=2027-02-07&trial=1"        # 这天要不要上班（含调休、补班）
curl "https://2s.io/api/fx/rates?base=CNY&symbols=USD,HKD,JPY&trial=1"   # 人民币汇率
curl "https://2s.io/api/chinese/pinyin?text=%E9%87%8D%E5%BA%86%E9%93%B6%E8%A1%8C&trial=1"   # 汉字转拼音
```

SDK 也可以切到试用模式：

```ts
import { TwoS } from '@2sio/sdk'

const trial = new TwoS({ trial: true })              // 不需要私钥
const { data } = await trial.chinese.lunar({ date: '2027-02-06' })
console.log(data.items[0].lunarDateZh)               // 丁未年正月初一
```

```python
from twosio import TwoS

trial = TwoS(trial=True)                              # 不需要私钥
print(trial.chinese.pinyin(text="重庆银行").data["items"][0]["pinyin"])
```

## 用中文找接口

不确定该调哪个接口时，直接用中文描述需求（免费试用同样适用）：

```bash
curl "https://2s.io/api/search/endpoints?q=%E4%BA%BA%E6%B0%91%E5%B8%81%E6%B1%87%E7%8E%87&trial=1"   # q=人民币汇率
```

返回最相关的接口，包含路径、价格以及中文标题和说明。支持 A2A 协议的智能体可以向 `https://2s.io/a2a` 发送中文 `message/send` 请求，得到中文的接口推荐（免费）；智能体名片在 <https://2s.io/.well-known/agent-card.json>。

## 接入 MCP

适用于 Cherry Studio、Trae、Cline、Cursor、Claude Desktop / Claude Code 等支持 MCP 的客户端。把下面的内容加入 MCP 配置（`TWOS_TRIAL=1` 为免费试用模式，不需要私钥）：

```json
{
  "mcpServers": {
    "2sio": {
      "command": "npx",
      "args": ["-y", "@2sio/mcp"],
      "env": { "TWOS_TRIAL": "1" }
    }
  }
}
```

- **Cherry Studio**：在“设置 → MCP 服务器”中添加一个 stdio 类型的服务器，命令填 `npx`，参数填 `-y` 和 `@2sio/mcp`，环境变量填 `TWOS_TRIAL=1`。
- **Trae / Cursor / Cline**：在 MCP 配置文件（如 `mcp.json`）中粘贴上面的 JSON。
- **Claude Code**：`claude mcp add 2sio --env TWOS_TRIAL=1 -- npx -y @2sio/mcp`
- npm 访问较慢时，把参数改为 `["-y", "--registry=https://registry.npmmirror.com", "@2sio/mcp"]`。
- 不想安装也可以直接连接远程服务 `https://2s.io/mcp`（Streamable HTTP）。注意：远程服务付费调用时私钥会经过 2s 的服务器，介意的话请用本地 `npx` 方式。

按次付费时，把 `env` 换成钱包私钥和消费上限：

```json
"env": { "EVM_PRIVATE_KEY": "0x…", "TWOS_MAX_PRICE_USD": "0.05", "TWOS_BUDGET_USD": "2" }
```

不设置时默认单次上限 $0.50、单个会话上限 $5。建议使用余额很小的专用钱包。

## 计费与结算

- 每个接口单独定价，每次 $0.0025 起，价格见 <https://2s.io/zh> 各接口页面或 `/api/directory`。
- 结算走 [x402](https://www.x402.org/) 协议：未付款的请求返回 HTTP 402 和报价，客户端用钱包签名后重试，费用以 USDC 在 Base 或 Solana 链上结算。SDK 和 MCP 服务会自动完成这一过程。
- SDK 只向 2s 官方收款地址付款、只接受 USDC，并可设置单次价格上限（`maxPriceUsd`）。
- AI 类接口支持 `upto` 方案：按报价上限授权，按实际用量结算。
- 参数校验失败不收费。写入类接口和依赖付费上游的接口先结算再执行，结算后出错仍会计费。

> 请自行确认所在地区的法律法规是否允许使用加密资产支付。本文档只说明技术接入方式，不构成任何要约或推广。

## 中文与中国相关接口

| 接口 | 说明 |
|---|---|
| `chinese.workday` | 中国大陆工作日查询：按国务院节假日安排判断某天是否上班，含调休、补班（2007–2027） |
| `calendar.holidays` / `calendar.business-days` | 节假日列表、工作日推算（`country=CN` 使用官方放假安排） |
| `chinese.lunar` | 公历 / 农历互转，含干支、生肖、节日、节气（1901–2100） |
| `chinese.id-card` | 居民身份证号格式与校验位检查（仅校验格式，不做实名核验，不存储） |
| `chinese.uscc` | 统一社会信用代码格式与校验位检查 |
| `chinese.pinyin` / `chinese.convert` / `chinese.detect` / `chinese.segment` | 汉字转拼音、简繁转换、中文检测、中文分词 |
| `fx.rates` / `convert.currency` | 人民币等货币汇率与换算（欧洲央行参考汇率） |
| `geocode.address` / `weather.forecast-global` / `weather.air-quality` | 中文地址解析、全球天气预报、空气质量 |
| `search.web` / `news.search` | 实时网页与新闻搜索，`lang=zh-CN` 指定中文结果 |
| `ai.chat` / `ai.translate` | 多模型对话（含 DeepSeek 等）与翻译 |

完整目录见 <https://2s.io/zh>，纯文本清单见 <https://2s.io/llms-zh.txt>。

## 链接

- 中文文档：<https://2s.io/zh>
- 接口目录（JSON）：<https://2s.io/api/directory> · OpenAPI：<https://2s.io/openapi.json>
- npm：[`@2sio/sdk`](https://www.npmjs.com/package/@2sio/sdk)、[`@2sio/mcp`](https://www.npmjs.com/package/@2sio/mcp) · PyPI：[`2sio`](https://pypi.org/project/2sio/)
- 问题反馈：<https://github.com/2s-io/sdk/issues>
