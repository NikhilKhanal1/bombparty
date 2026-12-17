# Database backups

A GitHub Actions job (`.github/workflows/backup.yml`) runs every night at 10:17 UTC. It dumps the production
database, encrypts the dump with a passphrase (AES-256) and keeps it as a workflow artifact for 90 days.
The repository is public, so nothing is ever stored unencrypted.

## One-time setup

In the repository: Settings, Secrets and variables, Actions, New repository secret.

- `BACKUP_DATABASE_URL`: the public Postgres connection string from Railway (Postgres service, Variables, `DATABASE_PUBLIC_URL`).
- `BACKUP_PASSPHRASE`: a passphrase of at least 16 characters. Keep a copy somewhere safe (a password manager).
  Without it the backups cannot be read by anyone, including you.

Then run it once by hand: Actions, Nightly database backup, Run workflow.

## Getting a backup

Actions, Nightly database backup, pick a run, download the artifact (a zip holding one `.pgc.gpg` file).

## Restoring

Needs `gpg` and the Postgres client tools (`pg_restore` of the server's version or newer).

    BACKUP_PASSPHRASE='...' scripts/restore-backup.sh bombparty-YYYY-MM-DD.pgc.gpg 'postgres://...new empty database...'

Restore into a new, empty database first and point the app at it once it looks right. `--replace` as a third
argument restores over an existing database instead (its tables are dropped first).

## Things to know

- GitHub pauses scheduled jobs in a repository with no activity for 60 days, and emails first. Any push resumes them.
- A failed run emails the repository owner.
- If the database password is rotated on Railway, update `BACKUP_DATABASE_URL`.
