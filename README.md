# Murlidhar Assumal store

Website and admin panel in one Node.js app. Needs Node 24.

    npm install
    npm start

- Website: http://localhost:3000
- Admin: http://localhost:3000/admin

The first start creates the login `admin` and prints its password once. Change it under Account and backup.
Lost it? Run `npm run reset-password`.

## Put it on Vercel

1. In the Vercel project, open Storage and add **Turso Cloud**. Pick the region nearest your customers and connect it
   to this project for Production. That sets `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`;
   the same names starting with `STORAGE_` work too.
2. In Settings > Environment Variables, add `ADMIN_PASSWORD` with a strong password. It is used once, to create the
   login `admin`. Without it, a random password is printed in the first request's log.
3. Redeploy. The tables and starting content are created on the first request.

`vercel.json` runs the app in Mumbai (`bom1`). If the database is in another region, use the Vercel region nearest to it.

## Data

Products, orders, settings and photos all live in one database: Turso when `TURSO_DATABASE_URL` is set, otherwise the
file `data/store.db`.

Admin > Account and backup downloads everything as `store-backup-DATE.sql.gz`. To restore it into a new, empty database:

    gunzip store-backup-DATE.sql.gz
    turso db create NEW-NAME --from-dump store-backup-DATE.sql    # Turso
    sqlite3 data/store.db < store-backup-DATE.sql                 # local file; move the old one away first

## Settings for hosting

| Variable | Use |
| --- | --- |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Hosted database. Required on Vercel |
| `ADMIN_PASSWORD` | First admin password, instead of a random one |
| `PORT` | Port, default 3000 |
| `DATA_DIR` | Folder for the local database, default `./data` |
| `NODE_ENV=production` | Secure cookies; needs HTTPS. Automatic on Vercel |
| `TRUST_PROXY=1` | Set when behind one reverse proxy, such as nginx. Automatic on Vercel |

## Tests

    npm test

## Starter product photos and prices

The six starter products show retail prices found online in December 2026. Replace them with your own rates in Admin > Products.

Their descriptions, features, specifications and directions come from the packs and the makers' websites. Check them against the packs you sell.

Photos in `public/img/products/`:

- Colgate, Lux and Garnier: Open Beauty Facts contributors, [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/), cropped and backgrounds removed.
- Ariel (ariel.in), Wheel and Pond's (IndiaMART listings): not openly licensed. Replace them with your own photos before using the site for real business.
