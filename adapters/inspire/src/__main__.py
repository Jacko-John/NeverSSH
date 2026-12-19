"""Run from the source directory or the embedded zipapp using the CLI's Python."""

import sys

if sys.version_info < (3, 11):  # noqa: UP036 - an existing CLI may use older Python
    sys.exit(78)

try:
    from neverssh_inspire.cli import main
except ImportError:
    sys.exit(78)

sys.exit(main())
