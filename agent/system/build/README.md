# Tracera Server Agent 构建基线

源码基线是 Beszel `v0.19.0`，对应提交
`180f21879e0eb1d2ac1421049027c97d6223bc39`。

仓库固定使用 Go `1.27.5`。宿主机没有 Go 时，使用官方镜像
`golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d`：

```bash
docker run --rm \
  -v "$PWD/agent/system:/src" \
  -w /src \
  golang:1.27.5-alpine3.25@sha256:5f45016684b61f62471a0fb44e9f5db16a4583df2cd2897c8e601123415c124d \
  go test -tags testing ./...
```

Tracera Fork 只能包含 Agent 采集与协议代码。禁止引入 Beszel Hub、PocketBase、
站点、SSH 兜底和自更新代码。
