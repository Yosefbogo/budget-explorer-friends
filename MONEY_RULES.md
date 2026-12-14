# Money rules

These rules decide what every transaction in `/budget/live` counts as. Every page follows them: Snapshot, Transactions, Budget, Income, Trends, Stats and Export. If two pages ever show different spending for the same month and the same accounts, that is a bug.

The rules live in one place in the code: `moneyKindSql()` in `cf/src/books_api.js`. If you change a rule here, change it there too, and update the tests in `tests/books_api.test.mjs` (the "money rules" section).

## The five kinds

Every transaction is exactly one of these. They are checked in this order, and the first one that fits wins.

| # | Kind | What it is | How the app knows |
|---|---|---|---|
| 1 | **Transfer** | Money moving between your own accounts: paying a credit card, moving money to savings, investing. | The category is `Transfer`, `Card Payment` or `Savings (X Money)` (`To savings – outside budget` was retired on 2026-11-29: its money in became Income, its money out went back to the owner to file). **Or** it has no category yet and the bank (Plaid) labels it a credit card payment or a savings/investment transfer. A payment that arrives on a credit card counts too. |
| 2 | **Income** | Money you earn. | The category is an income category: its name starts with "Income" or "Inflow", or its group is Income. |
| 3 | **Unfiled money in** | Money that came in, but you haven't said what it is yet. | Money in with no category. |
| 4 | **Refund** | Money given back for something you bought. | Money in with a spending category, for example a $20 refund filed under Groceries. |
| 5 | **Spending** | Money you spent. | Everything else that is money out, including charges with no category yet. |

## The rules

1. **Transfers are never spending and never income.**
   - Paying a $100 credit card bill from checking is not a second $100 of spending; the purchase on the card already counted.
   - Transfers can be shown on Transactions with "Include transfers", but they never count in a total.
2. **Spending is what you bought minus what was refunded.**
   - $60 of groceries and a $20 grocery refund is $40 of grocery spending.
   - Every page uses this net number.
3. **Income is only money in an income category.**
   - Refunds are not income.
   - Money from your own accounts is not income.
4. **Unfiled money in counts as nothing until you file it.**
   - It is listed on the Income page and in Review so you can give it a category.
   - It can never lower your spending.
5. **Unfiled charges count as spending.**
   - Money going out is almost always spending, so it shows as "Uncategorized" until you file it.
   - It is better to see it than to have it vanish.
6. **Your category always wins.**
   - The bank's label is only used when a transaction has no category.
   - If the bank calls something a transfer but it was really a purchase, give it a spending category and it counts.
7. **Pending charges count.**
   - They are real money leaving. They are marked "Pending".
   - When the bank posts the charge, the posted one replaces the pending one.
8. **Dates are the bank's posted date, in Eastern time.** A month is every transaction dated from the 1st to the last day of that month. **Exception: "Count in month".** The owner can set a transaction's `budget_month` (YYYY-MM, at most 12 months from the posted month) from its row on Transactions. That row then counts on the 1st of that month everywhere a month is chosen or totaled: Budget, Stats, Snapshot, Income, Trends, the Transactions month filter and the month lists (`countDateSql` in `books_api.js`). Use it for a rent check written early for next month, or a paycheck that arrives weeks after the month it covers. The bank's posted date is never changed; Compare (reconcile) and the AI test still use it, and the export has both (`date` and `counts_in_month`). Empty or null means the bank's month.
9. **Net = income − spending.**

## Example

| Transaction | Account | Amount | Category | Counts as |
|---|---|---|---|---|
| Big Store | Credit card | $100 out | Dining Out | Spending $100 |
| Fresh Market | Credit card | $60 out | Groceries | Spending $60 |
| Fresh Market refund | Credit card | $20 in | Groceries | Refund −$20 |
| Card autopay | Checking | $100 out | (none; bank says card payment) | Transfer |
| Payment thank you | Credit card | $100 in | (none; bank says card payment) | Transfer |
| Employer payroll | Checking | $3,000 in | Income – Paycheck | Income $3,000 |

**Result on every page:** spending **$140**, income **$3,000**, net **+$2,860**.

## Accounts left out before these rules run

A merged, hidden, or deleted account does not count, and neither does a transaction marked removed or replaced by a newer row. Those columns are added by budget-bot. Until they exist, nothing extra is left out. An account marked missing still counts. The Accounts page says it is not updating.

## What these rules do not do (yet)

- **Person-to-person payments (Zelle, Venmo) are not treated as transfers automatically.**
  - The bank labels these "account transfers" whether you are paying yourself or paying your landlord.
  - They count as spending (or unfiled money in) until you file them. If one is really a move between your own accounts, file it as `Transfer`.
- **A transfer between two of your accounts with no category and no bank label is not detected.** It counts as spending on one side and unfiled money in on the other. File both sides as `Transfer`. A Rule does it automatically next time.

## Trips (owner's decision 2026-12-01)

A trip category (Settings → Trips) is left out of each month's spending, the "usual" comparison and the net on Snapshot and Stats. Trips are shown in their own section, each with its total to date across all months (charges minus refunds). Categorizing is unchanged: a trip charge keeps its category and its kind. Code: `cf/src/live/monthly.ts`; test: `tests/monthly_trips.test.mjs`.

## Trip cash (Trip Mode, owner's decision 2026-12-07)

Cash typed in on `/budget/trip` follows the trip rule above: each spend is saved with the trip's category (for example `Colombia Trip`), so it is left out of monthly spending and shown with the trip, like a card charge filed to the trip. The everyday category picked on the page (Taxi, Food, ...) is kept in `trip_cat`, only for the trip summary. Amounts are saved in dollars (`amount`, Plaid sign) with the pesos as typed in `orig_amount`, `orig_currency` and the rate in `fx_rate` (pesos per dollar).

- **ATM cash ("Cash (trip)", `manual:trip-cash`).** Taking pesos out of an ATM is a `Transfer` into this wallet: dollars out of the bank in, pesos received kept in `orig_amount`. The bank's ATM row should also be `Transfer` (the page marks it when you pick it), so the withdrawal itself is never spending; the pesos count when you spend them. The wallet's rate is pesos received ÷ dollars out over all top-ups, fees included, and every peso spent from it is turned into dollars at that rate.
- **Free cash ("Free cash", `manual:free-cash`).** Cash that was never part of net worth. Entering how much you have saves nothing in the books (a note in KV for "cash left"). Each spend saves two rows: the spend (counted on the trip like any cash spend) and a matching `Transfer` in called "Free cash used" for the same amount, so the money "comes in" at the moment it is spent. The wallet always sums to zero, net worth never sees it, and income is unchanged.
- **The wallets** are manual accounts marked `closed`: net worth leaves them out and does not call itself incomplete because they have no bank balance. Their transactions count like any other row. They are listed with a Closed label on Accounts.
- **Delete / Undo** really deletes the entry and its free-cash match. Only Trip Mode's own rows can be deleted (`trip:` id, one of the two wallets, `source = 'manual'`); a bank row never is.
- **Test mode** (the Test pill, added 2026-12-07): entries carry `trip_test = 1` and are saved archived with `archive_reason = 'trip-test'`, so no total, list, the daily email or Live ever counts them; lists that show archived rows and the Archive page leave them out too. "Delete all test entries" removes them all.
- **ATM Transfer undo:** marking a bank ATM row as `Transfer` saves its category, source and flag in `trip_atm_links`; Undo puts them back (only while the row is still `Transfer`). The only other bank-row changes are the owner actions in "Trip Mode rework" below.
- **Rates:** Cash (trip) spends use the wallet's ATM rate. Free cash uses a typed rate, else the daily rate (`fx_rates`, a cron and the page fetch it from free public feeds), else the ATM rate.
- **Multi-day costs** (`trip_days`) change only how the trip dashboard spreads them over days; the dollars saved are the same.
- **Count cash:** a gap between counted and expected pesos is saved as a "Cash count adjustment" on the trip (positive = cash spent and not typed, negative = refund).
- **TravelSpend import:** cash rows from a TravelSpend CSV are saved like typed spends (TravelSpend's own dollar amount when its home currency is USD). Card rows are skipped by default because the bank already has them.
- Money totals: none of the above changes any existing total; real trip cash counts only on the trip, as before.

Code: `cf/src/trip_api.js`, `cf/src/live/TripPage.tsx`; test: `tests/trip_api.test.mjs`.

## Trip Mode rework (2026-12-10)

- **Subcategories** are per trip, stored in KV `trip_subcats:<trip>` (default Food, Groceries, Transport, Lodging, Activities, Shopping, Tips, Other). They only fill `trip_cat`. Renaming or removing one relabels `trip_cat` on that trip's rows; no amount or category changes.
- **Card rows on the trip** can get a note and a subcategory (`note`, `trip_cat`). Amount, date and category stay the bank's.
- **Add card charges to the trip** (owner button): a posted bank charge dated in the trip (to 3 days after) that is not already a trip, transfer, income or ATM row gets `category` = the trip, `category_source = 'user'`. This moves it out of monthly spending into the trip. Undo (10 s) and "Not part of the trip…" put a chosen everyday category back. Nothing is added automatically.
- **Editing a cash spend** (name, note, subcategory, amount, date, days) re-computes dollars from the stored peso rate; a free-cash spend's matching `Transfer` follows, so the wallet still sums to zero.

## Trip Mode cash funding (cash pool, owner's decision 2026-12-14)

The trip's cost is how many dollars were lost: **card and bank charges on the trip at their real dollars, plus the dollars paid to get local cash**. Record each exchange or ATM withdrawal with the actual USD paid, including fees, and the COP received. A row linked to a bank or X Money withdrawal always uses that withdrawal's real amount (so a pending amount that changes when it posts changes the trip). Gifted or other pesos can be entered with zero dollars.

- **Pesos received** = the sum of the funding rows' pesos (free pesos included). **Pool rate** = pesos received / dollars paid; free pesos lower it on purpose (for example a loan repaid inside a card charge).
- Every cash spend (wallets `manual:trip-cash` and `manual:free-cash`, plus the matching "Free cash used" Transfer) is worth pesos / pool rate. It is stored on the row (`amount`, `fx_rate`); `orig_amount` and `orig_currency` stay the pesos typed in. The rows are priced again whenever funding or cash rows change, a linked withdrawal's dollars change (bot sync or Trip page load), or a cash row is edited, so the trip category in the budget matches the Trip page. Code: `tripMatchPoolReprice` in `shared/trip_matching.js`.
- **Pesos left** = pesos received - pesos spent, worth dollars paid - cash spent dollars. Category subtotals + pesos left = the headline total exactly. If more pesos were spent than received, the page shows the shortfall (pesos left is negative); it never hides it.
- Until a trip has funding with dollars there is no pool rate: new pooled cash spends get a temporary 3,500 per dollar and are priced again as soon as funding is added. Dollar-only cash entries and card charges are never repriced.
- The budget's trip category holds the card charges plus the cash spent at the pool rate; the unspent pesos ("pesos left") are only on the Trip page. An ATM fee refund (a separate credit on the bank account) is shown on the ATM row but not subtracted from the total. Test funding is separate from real funding.
