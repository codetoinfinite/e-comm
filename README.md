# Murlidhar Assumal store

Website and admin panel in one Node.js app. Needs Node 22 or newer.

    npm install
    npm start

- Website: http://localhost:3000
- Admin: http://localhost:3000/admin

The first start creates the login `admin` and prints its password once. Change it under Account and backup.
Lost it? Run `npm run reset-password`.

## Data

Everything lives in `data/`: the database and uploaded photos. Admin > Account and backup downloads a copy.
To restore, stop the app, put the backup's files into `data/`, and start it again.

## Settings for hosting

| Variable | Use |
| --- | --- |
| `PORT` | Port, default 3000 |
| `DATA_DIR` | Data folder, default `./data` |
| `ADMIN_PASSWORD` | First admin password, instead of a random one |
| `NODE_ENV=production` | Secure cookies; needs HTTPS |
| `TRUST_PROXY=1` | Set when behind one reverse proxy, such as nginx |

Use a server or VPS with a permanent disk and HTTPS. Hosts that wipe the disk on each deploy will lose products and orders.

## Tests

    npm test
