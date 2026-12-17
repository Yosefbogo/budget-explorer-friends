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

**Time:** about 45 minutes, once. A computer is easier than a phone for setup.

**You need:**
- an email address
- your online banking usernames and passwords (you type these only into your bank's own
  secure window, never into this site)

**Cost:**

| Service | What it does | Cost |
|---|---|---|
| GitHub | Keeps your copy of the app | Free |
| Cloudflare | Runs the website and stores your data | Free |
| Plaid | Connects to your banks safely | Free for up to 10 bank logins |

Plaid's free plan counts **every bank login you ever connect, even ones you later
remove.** Only connect banks you really use.

**Keep these private:** the Plaid keys you'll copy in Step 3 work like a password.
Never post them, text them, or send them to anyone, including the person who shared
this with you.

---

## Step 1: Make a GitHub account

1. Go to **https://github.com/signup**.
2. Type your email, make a password, and pick a username.
3. Type in the code GitHub emails you.

Done. You won't need to open any code.

## Step 2: Make a Cloudflare account

1. Go to **https://dash.cloudflare.com/sign-up**.
2. Type your email and make a password.
3. Open the email from Cloudflare and tap the link to confirm.
4. If it asks you to pick a plan, pick **Free**.

## Step 3: Get your Plaid keys

Plaid is the company that banking apps use to connect to banks. You need your own
Plaid account.

1. Go to **https://dashboard.plaid.com/signup** and make an account.
2. A new account can only use pretend banks ("Sandbox"). To connect your real banks, tap
   **Try for free** in the **Free trial** box on the Plaid home page. It gives you 10 bank
   connections for free.
3. Plaid asks a few questions. Say it's **a personal budgeting app for my own household**,
   only for you. Answer the rest honestly.
4. Go to **https://dashboard.plaid.com/developers/keys**.
5. Keep this page open. In Step 4 you'll copy two things from it:
   - **client_id**
   - **Production secret** (if there's no Production secret yet, Plaid hasn't finished
     the free trial setup; wait for their email, or try the app first with pretend banks:
     see "Trying it without a real bank" near the end)

## Step 4: Press the button

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Yosefbogo/budget-explorer-friends)

1. Tap the orange **Deploy to Cloudflare** button above and sign in to Cloudflare.
2. You'll see **Set up your application**. Fill it in from top to bottom:
   - **Git account:** tap **New GitHub connection**, sign in to GitHub, and tap
     **Authorize** (or **Install**). This lets Cloudflare make your own copy of the app
     in your GitHub account.
   - **Create private Git repository:** tick this box.
   - **Project name:** leave `budget-explorer`.
   - **KV namespace (there are two):** leave both on **+ Create new**, but give them
     **different names**, or the deploy fails:
     - first one: `budget-explorer-prefs`
     - second one: `budget-explorer-sync`
   - **D1 database:** leave **+ Create new** and the name `budget-db`. Leave **Database
     location hint** and **Enable read replication** as they are.
   - **PLAID_CLIENT_ID:** paste the **client_id** from Step 3.
   - **PLAID_SECRET:** paste the **Production secret** from Step 3.
   - **Build command**, **Deploy command**, **Preview command:** leave them as they are.
   - **Enable Preview builds:** leave off.
   - **Protect with Cloudflare Access:** leave off for now. Step 5 does this.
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

## Step 5: Lock the site so only you can open it

Your site won't show any money data until you do this step. It will show a "locked"
page instead. That's on purpose.

1. Go to **https://dash.cloudflare.com** and open **Workers & Pages**.
2. Tap your app (it's called **budget-explorer** unless you changed the name).
3. Open **Settings**, then **Domains & Routes**.
4. Next to the **workers.dev** address, tap the **⋯** menu, then **Enable Cloudflare
   Access** (the wording may be slightly different).
5. If it asks for a team name, type any short name (for example your last name) and pick
   the **Free** plan. It may ask for a card to confirm the free plan; you won't be charged.
6. When Access is on, tap **Manage Cloudflare Access**. You'll see two values. Copy them:
   - the **team domain** (it ends in `.cloudflareaccess.com`)
   - the **Application Audience (AUD) tag** (a long string of letters and numbers)
7. In the Access settings, open **Policies** and make sure the rule allows **only your
   email address** (add your spouse's email too if they should see it).
8. Go back to your app in **Workers & Pages**, then **Settings**, then **Variables and
   Secrets**. Tap **+ Add** two times:
   - Name **TEAM_DOMAIN**, value: the team domain you copied
   - Name **POLICY_AUD**, value: the AUD tag you copied
9. Tap **Deploy** (or **Save and deploy**).

## Step 6: Open your site and connect a bank

1. Open the `.workers.dev` address from Step 4.
2. Type your email. Cloudflare emails you a code. Type the code.
3. Tap **Settings** (bottom of the screen). Open **Accounts**, then tap
   **+ Link a new bank**. Pick your bank and sign in through the bank's own secure window.
   Repeat for each bank.
4. Wait a few minutes, then open **Transactions**. Plaid can bring in up to two years of
   history. After this, your banks refresh by themselves once a day. To check right
   away, open **Settings → Accounts** and tap **Sync now**.
5. Back in **Settings**, fill in:
   - **Budget start**: the date your budget counts from, and a name for it (for example
     "the move", shown as "Since the move")
   - **Income sources**: where your money comes from (for example your employers)
   - **Rename accounts**: short names for your cards
   - **Categories**: add the categories you want (Groceries, Rent, Dining out, and so on)

**Tip for your phone:** open your site in Chrome, tap **⋮**, then **Add to Home screen**.
It opens like an app.

---

## Using it

- **Snapshot:** this month at a glance.
- **Transactions:** everything, newest first. Swipe a row to change its category. Tap it
  to add a note. The **Needs attention** filter shows charges that aren't sorted yet.
  When you sort one, tick **Always use for this merchant** and the site learns.
- **Stats:** where the money went and how this month is going.
- **Ask:** ask questions about your spending in plain words. It uses Cloudflare's free AI.
- **Trip:** for travel. Add a trip in **Settings → Trips**, then type in cash spending in
  the local currency. Trip spending is kept separate from your monthly budget.
- **Settings:** accounts and net worth, categories, rules, import and export.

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

## Trying it without a real bank (optional)

Plaid gives every account free test keys. To try the app with a pretend bank first:

1. In Plaid, open **Developers → Keys** and copy the **Sandbox** secret.
2. In Cloudflare, open your app, then **Settings → Variables and Secrets**. Change
   **PLAID_SECRET** to the Sandbox secret, and add a variable **PLAID_ENV** with the
   value `sandbox`. Tap **Deploy**.
3. Link a bank. Pick any bank, and sign in with username `user_good` and password
   `pass_good`.
4. When you're ready for your real banks: put your **Production** secret back in
   **PLAID_SECRET** and delete **PLAID_ENV**. The pretend transactions stay. You can
   archive them in **Settings → Archive**.

## If something goes wrong

- **The site says "Locked":** look at the reason code at the bottom of the page.
  - `not-configured`: **TEAM_DOMAIN** or **POLICY_AUD** is missing. Redo Step 5, step 8.
  - `no-token`: Cloudflare Access isn't turned on for the address. Redo Step 5, steps 1 to 4.
  - `aud` or `iss`: one of the two values was copied wrong. Copy them again, with no
    extra spaces.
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
- **To delete everything:** in Cloudflare, delete the app under **Workers & Pages** and
  the database under **Storage & Databases → D1**. Then delete your Plaid account and
  your GitHub copy.
