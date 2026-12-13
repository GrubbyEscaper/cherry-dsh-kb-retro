# Cherry Studio × 本机 RAGFlow：MCP 封装流程

> 目标：让 Cherry Studio 里的 Agent 能"查本机 RAGFlow 的知识库"，而不是靠人肉复制粘贴。
> 实现方式：一个零依赖的 stdio MCP 服务器 `ragflow-mcp`，把 RAGFlow 的 REST API 暴露成 MCP 工具。

---

## 1. 链路

```
Cherry Studio Agent
      │  MCP (stdio, JSON-RPC 2.0, 换行分隔)
      ▼
ragflow-mcp  server.js                $MCP_DIR\ragflow-mcp\server.js
      │  HTTP + Authorization: Bearer <API key>
      ▼
RAGFlow Go v1.0.0  http://localhost:9380/api/v1/*
      │
      ├── elasticsearch 8.11.3   （文档引擎 / 向量检索）
      ├── mysql 8.0.40           （元数据）
      ├── minio (pgsty/silo)     （对象存储）
      ├── nats / kvrocks         （消息队列 / 缓存）
      └── ragflow-cpu            容器名 docker-ragflow-cpu-1
```

网页控制台：`http://localhost/`（nginx → ragflow，80 端口）
HTTPS 控制台：`https://localhost/`（443，自签证书）

---

## 2. 已经配置好的东西

| 项 | 值 |
|---|---|
| MCP 服务器文件 | `$MCP_DIR\ragflow-mcp\server.js` |
| 启动命令 | `$NODE_BIN $MCP_DIR\ragflow-mcp\server.js` |
| 环境变量 | `RAGFLOW_BASE_URL=http://localhost:9380`<br>`RAGFLOW_API_KEY=ragflow-z8fN…NkFRA` |
| Cherry 里的注册名 | `ragflow`（Settings → MCP 可查看/停用） |
| RAGFlow 账号 | `<admin 账号>` / `<自设口令>`（本机自建） |
| API Key 名称 | `cherry-mcp`（RAGFlow 设置页 → API Keys 可随时吊销重发） |
| 自检命令 | `node $MCP_DIR\ragflow-mcp\server.js --selftest` |
| 列工具命令 | `node $MCP_DIR\ragflow-mcp\server.js --list-tools` |

> ⚠️ API Key 目前以明文存在 Cherry 的 MCP 配置里——这是 MCP stdio 的常规做法，但别把这份配置分享出去；泄露了就在 RAGFlow 里删掉这把 key 重新生成。

---

## 3. 七个工具

| 工具 | 作用 | 关键参数 |
|---|---|---|
| `ragflow_health` | 查 db/redis/doc_engine/storage/mq 是否健康 | — |
| `ragflow_list_datasets` | 列出知识库 | `keywords`、`page`、`page_size` |
| `ragflow_create_dataset` | 新建知识库 | `name`（必填）、`parser_id`（默认 `general`） |
| `ragflow_list_documents` | 列知识库里的文档与解析状态 | `dataset_id` |
| `ragflow_upload_document` | 上传本机文件进知识库 | `dataset_id`、`file_path`（绝对路径） |
| `ragflow_parse_documents` | 触发切片 + 向量化 | `dataset_id`、`document_ids[]` |
| `ragflow_retrieval` | **核心**：语义+关键词混合检索 | `question`、`dataset_ids[]`、`similarity_threshold`、`vector_similarity_weight`、`top_k`、`page_size` |

设计上有两个细节：
- RAGFlow 1.0 的请求体是**严格 schema**（多一个字段就 400）。服务端会解析 `extra inputs are not permitted: xxx` 自动剔除该字段重试，所以跨小版本不会因为字段差异直接挂掉。
- 错误统一成 `isError: true` + 中文可读文本，Agent 能自己看懂是"知识库不存在"还是"RAGFlow 没起来"。

---

## 4. 典型使用流程

**一次性准备（需要你在 RAGFlow 网页里做）**

1. `http://localhost/` 登录 → **Settings → Model providers** 配一个 embedding 模型
   （如 Qwen / BGE / OpenAI text-embedding）；RAGFlow 不自带模型，**没有 embedding 模型时上传的文档解析不出向量，检索永远为空**。
2. 同一个地方配一个 chat 模型（RAGFlow 自带的对话/Agent 功能需要）。

**日常：让 Cherry 的 Agent 查知识**

```
1. ragflow_list_datasets                     → 拿到 dataset_id
2. ragflow_upload_document  {dataset_id, file_path: "$PATH"}
3. ragflow_list_documents   {dataset_id}      → 轮询 status 直到 parsed
4. ragflow_retrieval        {question, dataset_ids:[id]}
5. Agent 用返回的 chunks 组织答案（带 doc/chunk 来源）
```

增量维护：新文件重复 2→3；换知识库只改 `dataset_ids`。

---

## 5. 在 Cherry 里怎么用

- MCP 服务器已注册并激活（Settings → MCP 里能看到 `ragflow`，7 个工具）。
- 新建会话后，工具会以 `mcp__ragflow__*` 出现在 Agent 的工具列表里；直接在对话里说
  "用 ragflow 知识库回答：……"，或点名 `ragflow_retrieval`。
- 只想给某个助手用时：在助手设置里单独勾选这个 MCP 服务器。

---

## 6. 排障对照表

| 现象 | 原因 | 处理 |
|---|---|---|
| 工具调用报 `fetch failed` | RAGFlow 没起来 | 启动 Docker Desktop → `cd $RAGFLOW_DIR\docker && docker-compose -f docker-compose.yml up -d` |
| `401 Missing Authorization header` | API Key 错了/被删 | RAGFlow → API Keys 重新生成，更新 Cherry 里该 MCP 的 `RAGFLOW_API_KEY` |
| 检索结果永远空 | 没配 embedding 模型 / 文档没解析 | 配模型；`ragflow_parse_documents` 后确认 status=`parsed` |
| ES 容器反复重启 | `vm.max_map_count` 掉了（Docker/WSL 重启后失效） | `docker run --rm --privileged --pid=host alpine:3.20 nsenter -t 1 -m -u -n -i -p sysctl -w vm.max_map_count=262144` |
| 网页打不开但 API 通 | 只有 80/443 被占 | 改 `$RAGFLOW_DIR\docker\.env` 里的 `SVR_WEB_HTTP_PORT` |

---

## 7. 冒烟测试结果（2026-12-05）

```
initialize  -> ragflow-mcp 1.0.0, proto 2024-11-05
tools/list  -> 7 个工具
ragflow_health        -> {"db":"ok","redis":"ok","doc_engine":"ok","storage":"ok","message_queue":"ok","status":"ok"}
ragflow_create_dataset-> code 0, id 0f6887114404453a952ee9335a287dcc ("mcp-demo")
ragflow_list_datasets -> code 0, 1 个知识库
ragflow_retrieval     -> code 0, {"chunks":[],"total":0}   ← 空库，符合预期
```

> 测试留下的 `mcp-demo` 空知识库可以直接在网页里删掉。
