# Your own Budget Explorer

Budget Explorer is a private website that pulls in your bank and credit card
transactions every day, sorts them into categories, and shows you where your money
goes: transactions, a monthly budget, spending stats, income, net worth, and a trip
mode for cash spending abroad.

It runs in **your own** Cloudflare account. Your bank data never goes to the person who
shared this with you, or to anyone else. Only you, and anyone you invite, can open it.

You don't need to know anything about code. You will only tap buttons, copy, and paste.

---

## Before you start

**Time:** about 45 minutes of setup, once. Use a computer. Email codes and Plaid's checks
can make it take longer.

**You need:**
- an email address you can open right now (GitHub, Cloudflare and Plaid all email you
  codes or links)
- a phone with an authenticator app, such as Google Authenticator (Plaid needs it)
- later, for real banks: your online banking usernames and passwords (you type these only
  into your bank's own secure window, never into this site)

**We suggest starting with pretend banks.** Plaid's "Sandbox" gives you a fake bank so
you can see everything work first. "Switching to your real banks" near the end shows how
to move over.

If you already have a GitHub, Cloudflare or Plaid account, sign in instead of signing up.

**Cost:**

| Service | What it does | Cost |
|---|---|---|
| GitHub | Keeps your copy of the app | Free |
| Cloudflare | Runs the website and stores your data | Free |
| Plaid | Connects to your banks safely | Pretend banks: free. Real banks: Plaid's free trial (US and Canada) |

Cloudflare may ask for a card when you turn on its free sign-in service in Step 2. The free
plan isn't charged.

Plaid's free trial allows up to 10 real bank logins in total, and **removing a login
doesn't give it back.** Only connect banks you really use.

**Keep these private:** the Plaid keys you'll copy in Step 3 work like a password.
Never post them, text them, or send them to anyone, including the person who shared
this with you.

---

## Step 1: Make a GitHub account

1. Go to **https://github.com/signup** (or **https://github.com/login** if you already
   have an account).
2. Type your email, make a password, and pick a username.
3. Type in the code GitHub emails you.
4. GitHub may email **another** code the first time you sign in on a new computer. That's
   normal; type it in.

Done. You won't need to open any code.

## Step 2: Make a Cloudflare account

1. Go to **https://dash.cloudflare.com/sign-up**.
2. Type your email and make a password. You may see a quick "are you human" check.
3. Open the email from Cloudflare and tap the link to confirm, then go back to the
   dashboard. The first load can be slow.
4. If it asks you to pick a plan, pick **Free**.
5. Now turn on Cloudflare's free sign-in service, **Zero Trust**. It's what keeps your
   site private. Go to **https://one.dash.cloudflare.com** and follow the start-up
   screens:
   - **Team name:** type a short name, for example your last name plus "family"
     (`smithfamily`). **Write it down**: you'll type it in Step 4.
   - **Plan:** pick **Free**. Cloudflare may ask for a card to confirm the free plan; the
     free plan isn't charged.

   Forgot your team name? In Zero Trust, open **Settings**. Your **team domain** is
   shown there as `yourteam.cloudflareaccess.com`; the team name is the first part.

## Step 3: Get your Plaid keys

Plaid is the company that banking apps use to connect to banks. You need your own
Plaid account.

1. Go to **https://dashboard.plaid.com/signup**. Choose **Personal use** and type your
   email.
2. Fill in your name, country and a password (at least 9 characters, with a capital
   letter and a number). You may see an "are you human" check.
3. Open the email from Plaid and tap the link to confirm.
4. Go to **https://dashboard.plaid.com/developers/keys**. Plaid first asks you to turn on
   two-step sign-in:
   1. Tap **Set up two-factor authentication**, then **Authentication app**, then
      **Enable**.
   2. Type the code Plaid emails you.
   3. Scan the picture with your authenticator app (or type the setup key into it), then
      type the code the app shows.
   4. **Save the recovery code** somewhere safe (a password manager is best). Tap **Done**.
5. Open **https://dashboard.plaid.com/developers/keys** again. Keep this page open. In
   Step 4 you'll copy two things from it:
   - **client_id**
   - the **Sandbox** secret (pretend banks)

You don't need Plaid's free trial yet. That's for real banks, later.

## Step 4: Press the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Yosefbogo/budget-explorer-friends)

1. Tap the orange **Deploy to Cloudflare** button above and sign in to Cloudflare.
2. You'll see **Set up your application**. Fill it in from top to bottom:
   - **Git account:** tap **New GitHub connection**, sign in to GitHub, and tap
     **Authorize** (or **Install**). This lets Cloudflare make your own copy of the app
     in your GitHub account. Your GitHub name should then show in this box.
   - **Create private Git repository:** tick this box.
   - **Project name:** leave `budget-explorer`.
   - **KV namespace** (keeps your settings and sync status): leave it on **+ Create new**
     and the name `budget-explorer`.
   - **D1 database** (where your transactions are kept): leave **+ Create new** and the
     name `budget-db`. Leave **Database
     location hint** and **Enable read replication** as they are.
   - **PLAID_CLIENT_ID:** paste the **client_id** from Step 3.
   - **PLAID_SECRET:** paste the **Sandbox** secret from Step 3, even if the hint
     mentions Production.
   - **PLAID_ENV:** type `sandbox`.
   - **TEAM_DOMAIN:** type your Zero Trust team name from Step 2 (just the name, for
     example `smithfamily`).
   - **Build command**, **Deploy command**, **Preview command:** leave them as they are.
   - **Enable Preview builds:** if it's on, turn it off.
   - **Protect with Cloudflare Access:** turn it **on**. This puts Cloudflare's sign-in in
     front of your site.
   - **Advanced settings:** don't change anything.
3. Tap **Deploy**.
4. Wait about 3 to 5 minutes. When it's finished you'll see a green check and a web
   address that ends in **`.workers.dev`**. Copy that address and save it somewhere.
   That's your site.

What the button did for you:
- made your own copy of the app in your GitHub account
- made your private database
- turned on the daily bank refresh
- put your website online

If the green check doesn't come, see "The deploy in Step 4 failed" near the end.

## Step 5: Check the lock, and add your spouse (optional)

1. Open the `.workers.dev` address from Step 4. You should see Cloudflare's sign-in page
   asking for your email. That means the lock works.
   - If you see the app's **Locked** page instead, look at the reason code at the bottom
     and see "If something goes wrong".
2. **To let someone else in** (for example your spouse): go to **Workers & Pages**, tap
   your app, then **Settings → Domains & Routes**. Next to the **workers.dev** address,
   tap **Manage Cloudflare Access**, open **Policies**, and add their email. Only add
   people who may see all your money data.

## Step 6: Open your site and connect a bank

1. Open the `.workers.dev` address from Step 4.
2. Type your email. Cloudflare emails you a code. Type the code. (No code? Check spam,
   and use the same email as your Cloudflare account, or one you added in Step 5.)
3. Tap **Settings** (bottom of the screen). Open **Accounts**, then tap
   **+ Link a new bank**. With pretend banks, pick any bank and sign in with username
   `user_good` and password `pass_good`.
4. Wait a minute, then in **Settings → Accounts** tap **Sync now** and open
   **Transactions**. You should see pretend charges. If it's empty, wait a few minutes
   and tap **Sync now** again. After this, banks refresh by themselves once a day.
5. Back in **Settings**, fill in:
   - **Budget start**: the date your budget counts from, and a name for it (for example
     "the move", shown as "Since the move")
   - **Income sources**: where your money comes from (for example your employers)
   - **Rename accounts**: short names for your cards
   - **Categories**: add the categories you want (Groceries, Rent, Dining out, and so on)

**Put it on your phone's home screen:** on Android in Chrome, tap **⋮**, then **Add to
Home screen**. On iPhone in Safari, tap **Share**, then **Add to Home Screen**.

---

## Using it

- **Snapshot:** this month at a glance.
- **Transactions:** everything, newest first. Swipe a row to change its category. Tap it
  to add a note. The **Needs attention** filter shows charges that aren't sorted yet.
  When you sort one, tick **Always use for this merchant** and the site learns.
- **Stats:** where the money went and how this month is going.
- **Ask:** ask questions about your spending in plain words. Your question and the
  spending it needs go to Cloudflare's AI, in your own Cloudflare account. Nothing goes to
  the person who shared this.
- **Trip:** for travel. Add a trip in **Settings → Trips**, then type in cash spending in
  the local currency. Trip spending is kept separate from your monthly budget.
- **Settings:** accounts and net worth, categories, rules, import and export.

## Connect an AI (optional, advanced)

You can ask Claude, ChatGPT or another AI app about your budget, for example "How much did
we spend on groceries last month?" The connector is **read-only**: it can look up
transactions (with notes), budgets, categories, rules and trends, using the same
calculations as **Ask**. It can't change anything or fetch bank balances. What it looks up
is sent to the AI company you connect.

It's off until you set it up, once:

1. In Zero Trust, open **Access → Applications → Add an application → Self-hosted**.
   For the address, use your site's address plus `/api/books/mcp` (for example
   `budget-explorer.yourname.workers.dev/api/books/mcp`). Allow only your own email.
2. Open that application's **Advanced settings → Managed OAuth**, turn it on, and save.
3. Copy that application's **Application Audience (AUD) tag**. In Cloudflare, open your
   app, then **Settings → Variables and Secrets**, add **MCP_AUD** with that value, and
   tap **Deploy**.
4. On your site, open **Settings → AI → Connect an AI** and tap **Copy server URL**. In
   your AI app, add a remote MCP server (Streamable HTTP), paste the URL, and sign in with
   Cloudflare when asked. Your AI app must support OAuth resource indicators.

To disconnect every AI app, delete that Access application first, then remove **MCP_AUD**.

## Getting updates

Your copy updates itself. Every Monday it checks for a new released version, and if
there is one, it saves it to your GitHub copy. Cloudflare then updates your site within
a few minutes. Your data and your settings aren't touched.

**Update right now:** open your copy on **github.com**, tap the **Actions** tab, then
**Update Budget Explorer**, then **Run workflow**, then the green **Run workflow** button.

**Stop automatic updates:** same place, tap **⋯** (top right), then **Disable workflow**.
You can still update by hand with **Run workflow** after turning it back on.

**What updates can do:** an update replaces the app's code with the version the person
who shared this has released. That code runs next to your bank data, so only keep
updates on if you trust them. To check before updating, turn automatic updates off and
ask them what changed.

## Switching to your real banks

1. In Plaid, tap **Try for free** in the **Free trial** box on the home page. Say it's
   **a personal budgeting app for my own household**, only for you. Answer the rest
   honestly. Wait until Plaid approves it and a **Production** secret shows on
   **https://dashboard.plaid.com/developers/keys**.
2. In Cloudflare, open your app, then **Settings → Variables and Secrets**:
   - change **PLAID_SECRET** to the **Production** secret
   - change **PLAID_ENV** to `production`
   Then tap **Deploy**.
3. The pretend bank and its transactions stay. Archive them in **Settings → Archive**, or
   start fresh with a second copy if you prefer.
4. Link your real banks in **Settings → Accounts → + Link a new bank**.

## If something goes wrong

- **The site says "Locked":** look at the reason code at the bottom of the page.
  - `not-configured`: **TEAM_DOMAIN** is missing or misspelled. In Cloudflare, open your
    app, then **Settings → Variables and Secrets**, and set **TEAM_DOMAIN** to your Zero
    Trust team name (Step 2). Tap **Deploy**.
  - `no-token`: Cloudflare's sign-in isn't in front of the address. Open your app, then
    **Settings → Domains & Routes**. Next to the **workers.dev** address, tap **⋯**, then
    **Enable Cloudflare Access**. Reload your site.
  - `iss`: **TEAM_DOMAIN** names a different team than the one signing you in. Fix it as
    for `not-configured`.
  - `aud`: your site remembers the Cloudflare sign-in it first saw, and this one is
    different (this happens if you turned Access off and on again). Open your app, then
    **Settings → Domains & Routes → Manage Cloudflare Access**, copy the **Application
    Audience (AUD) tag**, and add it under **Settings → Variables and Secrets** as
    **POLICY_AUD**. Tap **Deploy**.
- **"Add the PLAID_CLIENT_ID and PLAID_SECRET secrets":** in Cloudflare, open your app,
  then **Settings → Variables and Secrets**, and add them (Step 3 has where to find them).
- **A bank says "sign in again":** in **Settings → Accounts**, tap **Reconnect** on that bank. This
  does **not** use up one of your 10 Plaid logins. Don't remove the bank and add it
  again, because that uses up a login.
- **The deploy in Step 4 failed:** in Cloudflare, open **Workers & Pages**, then your app,
  then **Deployments**, and tap the failed one. Take a screenshot of the red error
  and send it to whoever shared this. Never include your Plaid keys in a screenshot.
- **Anything else:** the error message names the real cause. Screenshot it and send it to
  whoever shared this.

## Your privacy

- Your data lives only in your own Cloudflare account.
- The person who shared this can't see it.
- Your bank passwords go only to your bank, through Plaid's window. This site never
  sees them.
- **To delete everything:** delete only what this app made, not whole accounts you may
  use for other things.
  - Cloudflare: the app under **Workers & Pages**, the D1 database `budget-db`, the KV store
    `budget-explorer`, and the Access application
    for your site (**Zero Trust → Access → Applications**).
  - GitHub: your copy of the app.
  - Plaid: remove your banks, or close the account if you made it only for this.
