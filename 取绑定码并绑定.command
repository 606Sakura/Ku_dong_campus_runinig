#!/bin/bash
# 中文名别名 —— 与 取绑定码并绑定.cmd 等价，转发给 get-bind-code.command（后者统一做 Node 预检）。
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" >/dev/null && pwd -P)" || exit 1
exec "$ROOT/get-bind-code.command" "$@"
