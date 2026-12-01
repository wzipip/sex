#!/usr/bin/env python3
"""把本地 data/ 从 v1 旧格式迁移到 v2 格式（不请求接口、不重新爬取）。

用法（在仓库根目录执行）：
    python scripts/migrate_data.py

等价于：
    python update_data.py --migrate-only

迁移后请检查输出的“实际变化文件数”，确认无误再提交推送。
"""

import os
import subprocess
import sys


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    result = subprocess.run(
        [sys.executable, os.path.join(root, "update_data.py"), "--migrate-only"],
        cwd=root,
    )
    return result.returncode


if __name__ == "__main__":
    sys.exit(main())
