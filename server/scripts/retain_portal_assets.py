"""Keep two previous generations of immutable browser chunks during release."""
import re
import shutil
from pathlib import Path

NAME = re.compile(r"[A-Za-z0-9_-]+-[A-Za-z0-9_-]{8}\.(?:js|css)")


def retain_assets(root: Path, stage: Path):
    target = stage / "client/dist/assets"
    current = root / "client/dist/assets"
    # A previous build may itself include compatibility files. Only count
    # its original assets when constructing the rolling two-release window.
    marker = ".release-assets"
    def originals(directory):
        manifest = directory / marker
        names = manifest.read_text().splitlines() if manifest.is_file() else [p.name for p in directory.iterdir()]
        return sorted(name for name in names if NAME.fullmatch(name))

    (target / marker).write_text("\n".join(originals(target)))
    previous = [d for d in (root / "releases").glob("*/client-previous/assets")
                if d.is_dir() and not d.is_symlink()]
    sources = [current]
    if previous:
        sources.append(max(previous, key=lambda d: d.parent.stat().st_ctime_ns))
    for source in sources:
        for name in originals(source):
            src, dest = source / name, target / name
            if not dest.exists() and src.is_file() and not src.is_symlink():
                shutil.copyfile(src, dest)
                dest.chmod(0o644)
