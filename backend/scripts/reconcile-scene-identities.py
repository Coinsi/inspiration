"""Preview or apply unique matches for unbound scene elements in one project."""

import argparse
import json
import uuid

from app.core.database import SessionLocal
from app.modules.asset.story_sources import reconcile_scene_identities


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("project", type=uuid.UUID)
    parser.add_argument("--apply", action="store_true", help="Save the matched asset IDs.")
    args = parser.parse_args()
    with SessionLocal.begin() as db:
        matches = reconcile_scene_identities(db, args.project, apply=args.apply)
        for scene, member, name, asset, asset_name in matches:
            print(
                json.dumps(
                    dict(
                        scene=str(scene),
                        member=str(member),
                        name=name,
                        asset=str(asset),
                        asset_name=asset_name,
                    ),
                    ensure_ascii=False,
                )
            )
        print(f"{len(matches)} matched scene uses ({'apply' if args.apply else 'preview'})")


if __name__ == "__main__":
    main()
