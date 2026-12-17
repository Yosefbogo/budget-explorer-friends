# Releasing updates (for the person sharing this)

Friends' copies update from the **`stable`** branch of this repository, not `main`.

- Work on `main`. Nothing on `main` reaches friends.
- To release: `git push origin main:stable` (or ask your AI helper to "release to friends").
  Every friend's copy picks it up on Monday, or right away when they tap **Run workflow**.
- Rules for anything that goes to `stable`:
  - Database migrations add only. Never drop, rename or rewrite data: nobody can fix a
    friend's database by hand. They are applied automatically on deploy.
  - Don't change `wrangler.toml`. Friends keep their own (it holds their database and
    storage IDs), so a new binding there would never reach them.
  - Don't count on changes to `.github/workflows/` reaching friends. GitHub doesn't let the
    update job change workflow files, so friends keep the update job they started with.
  - Run `npm test` first.
- If a release breaks something, push the previous good version to `stable` again
  (`git push --force origin <good-commit>:stable`) and friends get it on their next update.
