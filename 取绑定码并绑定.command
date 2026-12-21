#!/bin/bash
# 中文名别名 —— 与 取绑定码并绑定.cmd 等价，转发给 get-bind-code.command。
cd "$(dirname "$0")" || exit 1
exec "$(dirname "$0")/get-bind-code.command" "$@"