# arena-wayback

A link block on Are.na stores the page's URL. If that page goes offline or changes, what was collected is lost.

This tool watches the selected channels and saves the source URL of each block to the [Wayback Machine](https://web.archive.org/), then adds these fields to the block's connection in that channel:

- `wayback_status`: `saved` or `failed`
- `wayback_url`: the snapshot
- `wayback_at`: when the snapshot was taken
- `wayback_source`: the URL that was saved
- `wayback_error`: why it failed, if it did

[Connection metadata](https://www.are.na/developers/explore/connection/getConnection) isn't shown on the Are.na website but is accessible through the API.

This tool stores:

- your settings
- your Are.na token and archive.org keys, encrypted
- a record of each preserved block

You can delete all of it from the bottom of the Configuration page. Private channels are excluded from archiving. The channel list caches only their IDs, visibility and update times. Previously watched channels are removed when the next check detects they are private. Public records are hidden while Are.na authentication is paused.

Each user adds their own archive.org keys, so captures go through their own archive.org account.

With "New and existing", new blocks are saved first. Existing blocks are saved at most 750 a day per user, with the day starting at midnight UTC. This keeps a large backlog within the Cloudflare free plan's daily limits. Change the number with `DAILY_EXISTING_LIMIT` in `wrangler.toml`.

## Run your own copy

1. `npm install`, then `npx wrangler deploy`. Note the workers.dev URL it prints.
2. Create an Are.na OAuth application at https://www.are.na/developers/oauth/applications with the redirect URI `<your URL>/auth/callback`.
3. Set these secrets with `npx wrangler secret put <NAME>`:
   - `ARENA_CLIENT_ID` and `ARENA_CLIENT_SECRET`, from step 2
   - `ENCRYPTION_KEY` and `SESSION_SECRET`, each from `openssl rand -base64 32`
   - `ALLOWED_USER_IDS` (optional): comma-separated Are.na user IDs allowed to sign in. Leave it unset to let anyone sign in. Find yours as `id` at `https://api.are.na/v3/users/<your-username>`.
4. Open your URL, sign in with Are.na, and add your archive.org keys from https://archive.org/account/s3.php.
