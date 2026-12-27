# Private house viewer

Open Settings → 3D House. The worker checks the promoted house on startup and every 15 minutes. After a successful sync the Mac can go offline. The browser still needs access to Relay and the Three.js CDN.

The normal migration deploy creates the private `relay-house` bucket. No new environment variables are needed. The worker uses its existing Relay token and the GitHub CLI login of the account running the service. The server checks the worker owner's GitHub identity before accepting any bytes. The Supabase secret stays on the server.

## Checking the first sync

1. Verify the migration has run and the installed worker has updated.
2. Check for `House viewer synced` in the worker logs. If sync fails, verify that `gh auth status` works under the service account and that it can read the private house repository.
3. Reload the viewer. Check Existing House, a second camera and the garage comparison. Missing credentials or a failed transfer leave the previous version active. The worker retries on its next check.

## Updating the house

Promote a model in the source repository by updating `house/current.json` on main. The worker verifies the GLB checksum before upload. It sends 3 MiB parts through the worker API and publishes the version only after all referenced objects exist. Open viewers keep their own version. Older objects are retained.

Viewer scripts, saved cameras, scans and garage studies stay pinned to the reviewed source commit in `lib/house-assets.json`. To update those, review the asset paths and refresh the commit and SHA-256 hashes of the executable files together. The worker reloads the static files when the pinned commit changes. The viewer skips the interior scan when the new house checksum differs from its reviewed placement.
