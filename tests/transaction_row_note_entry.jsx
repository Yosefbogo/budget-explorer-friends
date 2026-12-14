// Entry for tests/transaction_row_note.test.mjs: bundles React and the shared row together.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Row, { useTransactionActions } from "../cf/src/live/TransactionRow.tsx";
module.exports = { React, renderToStaticMarkup, Row, useTransactionActions };
