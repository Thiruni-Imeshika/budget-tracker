(() => {
  "use strict";

  const STORAGE_KEY = "budget-tracker-static-v1";
  const ACCOUNTS = ["Cash", "Bank", "Card/Wallet", "Savings"];
  const DEFAULT_EXPENSES = [
    { name: "Food", icon: "🍽️" }, { name: "Travel", icon: "🚌" },
    { name: "Bills", icon: "💡" }, { name: "Shopping", icon: "🛍️" },
    { name: "Health", icon: "💊" }, { name: "Education", icon: "📚" }
  ];
  const DEFAULT_INCOME = [
    { name: "Salary", icon: "💼" }, { name: "Allowance", icon: "🎁" },
    { name: "Freelance", icon: "💻" }, { name: "Bonus", icon: "🎉" }
  ];
  const DEFAULT_STATE = {
    transactions: [],
    openingBalances: { Cash: 0, Bank: 0, "Card/Wallet": 0, Savings: 0 },
    monthlyLimit: 50000,
    expenseCategories: DEFAULT_EXPENSES,
    incomeCategories: DEFAULT_INCOME,
    categoryBudgets: {},
    recurringRules: [],
    goals: []
  };

  let state;
  let storageUnavailable = false;
  let statusTimer;

  const byId = (id) => document.getElementById(id);
  const clone = (value) => JSON.parse(JSON.stringify(value));

  function localDate(date = new Date()) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function currentMonth() {
    return localDate().slice(0, 7);
  }

  function money(value, decimals = 2) {
    return `Rs. ${Number(value || 0).toLocaleString("en-LK", {
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    })}`;
  }

  function showStatus(message, isError = false) {
    const status = byId("status");
    status.textContent = message;
    status.className = `status visible ${isError ? "error" : "success"}`;
    window.clearTimeout(statusTimer);
    statusTimer = window.setTimeout(() => status.classList.remove("visible"), 6000);
  }

  function validateState(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("The saved data is not a valid Budget Tracker backup.");
    }
    const requiredArrays = ["transactions", "expenseCategories", "incomeCategories", "recurringRules", "goals"];
    if (requiredArrays.some((key) => !Array.isArray(value[key]))) {
      throw new Error("The saved data is incomplete or has an unsupported version.");
    }
    if (!value.openingBalances || typeof value.openingBalances !== "object" ||
        !value.categoryBudgets || typeof value.categoryBudgets !== "object" ||
        Array.isArray(value.categoryBudgets) ||
        !Number.isFinite(Number(value.monthlyLimit)) || Number(value.monthlyLimit) <= 0 ||
        ACCOUNTS.some((account) => !Number.isFinite(Number(value.openingBalances[account])))) {
      throw new Error("The saved settings are incomplete or invalid.");
    }
    for (const categories of [value.expenseCategories, value.incomeCategories]) {
      if (categories.some((category) => !category || typeof category.name !== "string" ||
          !category.name.trim() || typeof category.icon !== "string")) {
        throw new Error("A saved category is invalid.");
      }
    }
    for (const tx of value.transactions) {
      if (!tx || typeof tx.id !== "string" ||
          !["expense", "income", "transfer"].includes(tx.type) ||
          !Number.isFinite(Number(tx.amount)) || Number(tx.amount) <= 0 ||
          typeof tx.category !== "string" || typeof tx.account !== "string" ||
          typeof tx.date !== "string" || (tx.type === "transfer" && typeof tx.toAccount !== "string")) {
        throw new Error("A transaction in the saved data is invalid.");
      }
    }
    for (const [category, limit] of Object.entries(value.categoryBudgets)) {
      if (typeof category !== "string" || !Number.isFinite(Number(limit)) || Number(limit) <= 0) {
        throw new Error("A saved category limit is invalid.");
      }
    }
    for (const rule of value.recurringRules) {
      if (!rule || typeof rule.id !== "string" ||
          !["expense", "income"].includes(rule.type) || typeof rule.category !== "string" ||
          !Number.isFinite(Number(rule.amount)) || Number(rule.amount) <= 0 ||
          !Number.isInteger(Number(rule.day)) || Number(rule.day) < 1 || Number(rule.day) > 28 ||
          !ACCOUNTS.includes(rule.account) || typeof rule.lastApplied !== "string") {
        throw new Error("A saved recurring rule is invalid.");
      }
    }
    for (const goal of value.goals) {
      if (!goal || typeof goal.id !== "string" || typeof goal.title !== "string" ||
          !Number.isFinite(Number(goal.targetAmount)) || Number(goal.targetAmount) <= 0 ||
          !Number.isFinite(Number(goal.savedAmount)) || Number(goal.savedAmount) < 0) {
        throw new Error("A saved savings goal is invalid.");
      }
    }
    return value;
  }

  function loadState() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved === null) return clone(DEFAULT_STATE);
      return validateState(JSON.parse(saved));
    } catch (error) {
      storageUnavailable = true;
      byId("transactionForm").querySelectorAll("input, select, button").forEach((item) => {
        item.disabled = true;
      });
      showStatus(`Could not load this browser's saved data: ${error.message}`, true);
      return clone(DEFAULT_STATE);
    }
  }

  function saveState(nextState) {
    try {
      validateState(nextState);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
    } catch (error) {
      showStatus(`Could not save your changes: ${error.message}`, true);
      return false;
    }
    state = nextState;
    storageUnavailable = false;
    render();
    return true;
  }

  function updateState(change) {
    if (storageUnavailable) {
      showStatus("Browser storage is unavailable. Changes were not saved.", true);
      return false;
    }
    const next = clone(state);
    change(next);
    return saveState(next);
  }

  function createId() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined && text !== null) node.textContent = String(text);
    if (className) node.className = className;
    return node;
  }

  function makeButton(text, action, id, className = "small-action") {
    const button = element("button", text, className);
    button.type = "button";
    button.dataset.action = action;
    button.dataset.id = id;
    return button;
  }

  function formatAccount(base, tag) {
    const cleanTag = (tag || "").trim();
    if (!cleanTag || cleanTag.toLowerCase().startsWith(base.toLowerCase())) return base;
    return `${base} (${cleanTag})`;
  }

  function baseAccount(label) {
    return ACCOUNTS.find((account) => label === account || label.startsWith(`${account} (`)) || label;
  }

  function accountWithSource(account, source) {
    if (account === "Savings") return `Savings (${source})`;
    return account;
  }

  function accountTotals(source = state) {
    const totals = Object.fromEntries(ACCOUNTS.map((account) => [
      account, Number(source.openingBalances[account] || 0)
    ]));
    for (const tx of source.transactions) {
      const from = baseAccount(tx.account);
      const to = baseAccount(tx.toAccount || "");
      const amount = Number(tx.amount);
      if (tx.type === "income" && Object.hasOwn(totals, from)) totals[from] += amount;
      if (tx.type === "expense" && Object.hasOwn(totals, from)) totals[from] -= amount;
      if (tx.type === "transfer") {
        if (Object.hasOwn(totals, from)) totals[from] -= amount;
        if (Object.hasOwn(totals, to)) totals[to] += amount;
      }
    }
    return totals;
  }

  function appendEmpty(container, message) {
    container.appendChild(element("div", message, "empty"));
  }

  function fillSelect(select, items, selectedValue) {
    select.replaceChildren();
    for (const item of items) {
      const option = document.createElement("option");
      option.value = item.value;
      option.textContent = item.label;
      select.appendChild(option);
    }
    if (selectedValue !== undefined && items.some((item) => item.value === selectedValue)) {
      select.value = selectedValue;
    }
  }

  function categoriesFor(type) {
    if (type === "income") return state.incomeCategories;
    return state.expenseCategories;
  }

  function renderAccountChoices() {
    const type = byId("transactionType").value;
    const fromItems = ACCOUNTS.filter((account) => type === "transfer" || type === "expense" || account !== "Savings")
      .map((account) => ({ value: account, label: account }));
    fillSelect(byId("fromAccount"), fromItems, byId("fromAccount").value || "Cash");
    fillSelect(byId("toAccount"), ACCOUNTS.map((account) => ({ value: account, label: account })),
      byId("toAccount").value || "Savings");
    const isTransfer = type === "transfer";
    byId("transferFields").classList.toggle("hidden", !isTransfer);
    byId("categoryWrap").classList.toggle("hidden", isTransfer);
    const selectedCategory = byId("transactionCategory").value;
    fillSelect(byId("transactionCategory"), categoriesFor(type).map((category) => ({
      value: category.name, label: `${category.icon || "*"} ${category.name}`
    })), selectedCategory);
    updateTransferDetails();
  }

  function updateTransferDetails() {
    const isTransfer = byId("transactionType").value === "transfer";
    const from = byId("fromAccount").value;
    const to = byId("toAccount").value;
    const showFromTag = ["Bank", "Card/Wallet"].includes(from);
    const showToTag = isTransfer && ["Bank", "Card/Wallet"].includes(to);
    byId("fromTagWrap").classList.toggle("hidden", !showFromTag);
    byId("toTagWrap").classList.toggle("hidden", !showToTag);
    if (!showFromTag) byId("fromTag").value = "";
    if (!showToTag) byId("toTag").value = "";
    byId("goalSelectWrap").classList.toggle("hidden", !isTransfer || to !== "Savings");
    fillSelect(byId("transactionGoal"), [
      { value: "", label: "General savings (no goal)" },
      ...state.goals.map((goal) => ({
        value: goal.id, label: `${goal.title} (${money(goal.savedAmount, 0)} / ${money(goal.targetAmount, 0)})`
      }))
    ], byId("transactionGoal").value);
  }

  function renderHome() {
    const totals = accountTotals();
    const totalBalance = Object.values(totals).reduce((sum, amount) => sum + amount, 0);
    const monthExpenses = state.transactions.filter((tx) =>
      tx.type === "expense" && tx.date.startsWith(currentMonth())
    ).reduce((sum, tx) => sum + Number(tx.amount), 0);
    const limit = Number(state.monthlyLimit);
    const percent = limit > 0 ? Math.min(100, monthExpenses / limit * 100) : 0;
    byId("topBalance").textContent = `Balance: ${money(totalBalance)}`;
    byId("monthlyBudgetText").textContent =
      `${monthExpenses > limit ? "Over limit" : percent >= 80 ? "Near limit" : "On track"}: ${money(monthExpenses)} / ${money(limit)}`;
    byId("monthlyBudgetProgress").style.width = `${percent}%`;
    byId("monthlyBudgetProgress").classList.toggle("over", monthExpenses > limit);
    byId("totalIncome").textContent = money(state.transactions.filter((tx) => tx.type === "income")
      .reduce((sum, tx) => sum + Number(tx.amount), 0));
    byId("totalExpense").textContent = money(state.transactions.filter((tx) => tx.type === "expense")
      .reduce((sum, tx) => sum + Number(tx.amount), 0));
    byId("currentBalance").textContent = money(totalBalance);
    renderSummaryReport(totalBalance);

    const accounts = byId("accountBalances");
    accounts.replaceChildren();
    for (const account of ACCOUNTS) {
      const row = element("div", undefined, "account-row");
      row.append(element("span", account), element("strong", money(totals[account])));
      accounts.appendChild(row);
    }
    const categorySummary = byId("categoryBudgetSummary");
    categorySummary.replaceChildren();
    const monthlyCategorySpend = new Map();
    for (const tx of state.transactions) {
      if (tx.type === "expense" && tx.date.startsWith(currentMonth())) {
        monthlyCategorySpend.set(tx.category, (monthlyCategorySpend.get(tx.category) || 0) + Number(tx.amount));
      }
    }
    const budgetEntries = Object.entries(state.categoryBudgets);
    if (budgetEntries.length) {
      const details = element("details");
      const summary = element("summary", `Category spending limits (${budgetEntries.length})`);
      details.appendChild(summary);
      for (const [category, categoryLimit] of budgetEntries) {
        const spent = monthlyCategorySpend.get(category) || 0;
        const row = element("div");
        row.style.marginTop = "10px";
        const line = element("div", `${category}: ${money(spent, 0)} / ${money(categoryLimit, 0)}`, "muted");
        const bar = element("div", undefined, "progress");
        const fill = element("div", undefined, "progress-fill");
        const categoryPercent = categoryLimit > 0 ? Math.min(100, spent / categoryLimit * 100) : 0;
        fill.style.width = `${categoryPercent}%`;
        fill.classList.toggle("over", spent > categoryLimit);
        bar.appendChild(fill);
        row.append(line, bar);
        details.appendChild(row);
      }
      categorySummary.appendChild(details);
    }
    renderFilters();
    renderTransactions();
  }

  function summaryText() {
    const income = state.transactions.filter((tx) => tx.type === "income")
      .reduce((sum, tx) => sum + Number(tx.amount), 0);
    const expense = state.transactions.filter((tx) => tx.type === "expense")
      .reduce((sum, tx) => sum + Number(tx.amount), 0);
    const balance = Object.values(accountTotals()).reduce((sum, amount) => sum + amount, 0);
    return `Budget Tracker summary\nIncome: ${money(income)}\nExpenses: ${money(expense)}\nBalance: ${money(balance)}`;
  }

  function renderSummaryReport(balance) {
    const report = byId("summaryReport");
    const income = state.transactions.filter((tx) => tx.type === "income")
      .reduce((sum, tx) => sum + Number(tx.amount), 0);
    const expense = state.transactions.filter((tx) => tx.type === "expense")
      .reduce((sum, tx) => sum + Number(tx.amount), 0);
    report.replaceChildren(
      element("div", `Income: ${money(income)}`),
      element("div", `Expenses: ${money(expense)}`),
      element("div", `Balance: ${money(balance)}`)
    );
  }

  function renderFilters() {
    const categoryFilter = byId("filterCategory");
    const selected = categoryFilter.value || "all";
    const names = new Set([
      ...state.expenseCategories.map((category) => category.name),
      ...state.incomeCategories.map((category) => category.name),
      ...state.transactions.map((tx) => tx.category)
    ]);
    fillSelect(categoryFilter, [
      { value: "all", label: "All categories" },
      ...Array.from(names).sort((a, b) => a.localeCompare(b)).map((name) => ({ value: name, label: name }))
    ], selected);
    const budgetCategory = byId("budgetCategory");
    const previousBudgetCategory = budgetCategory.value;
    fillSelect(budgetCategory, [
      { value: "", label: "Choose an expense category" },
      ...state.expenseCategories.map((category) => ({ value: category.name, label: category.name }))
    ], previousBudgetCategory);
  }

  function isDuplicate(tx, items) {
    return items.some((other) => other.id !== tx.id &&
      other.type === tx.type && other.date === tx.date && other.account === tx.account &&
      (other.toAccount || "") === (tx.toAccount || "") &&
      other.category.toLowerCase() === tx.category.toLowerCase() &&
      Number(other.amount).toFixed(2) === Number(tx.amount).toFixed(2));
  }

  function renderTransactions() {
    const container = byId("transactionList");
    container.replaceChildren();
    const search = byId("searchEntries").value.trim().toLowerCase();
    const type = byId("filterType").value;
    const category = byId("filterCategory").value;
    const matches = state.transactions.filter((tx) => {
      if (type !== "all" && tx.type !== type) return false;
      if (category !== "all" && tx.category !== category) return false;
      if (!search) return true;
      const fields = [tx.type, tx.category, tx.account, tx.toAccount, tx.date, tx.note].join(" ").toLowerCase();
      return fields.includes(search) || tx.date.startsWith(search);
    }).sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    if (!matches.length) {
      appendEmpty(container, state.transactions.length ? "No entries match these filters." : "Your entries will appear here after you add one.");
      return;
    }
    for (const tx of matches) {
      const item = element("article", undefined, `entry${isDuplicate(tx, state.transactions) ? " duplicate" : ""}`);
      const main = element("div", undefined, "entry-main");
      const title = element("div", undefined);
      title.append(element("strong", tx.category));
      title.append(element("span", tx.type, `badge ${tx.type}`));
      if (isDuplicate(tx, state.transactions)) title.append(element("span", "Possible duplicate", "badge duplicate-label"));
      const metadata = element("div", `${tx.type === "transfer" ? `${tx.account} → ${tx.toAccount}` : tx.account} • ${tx.date}${tx.note ? ` • ${tx.note}` : ""}`, "entry-meta");
      main.append(title, metadata);
      const side = element("div", undefined);
      side.className = "entry-amount";
      side.style.color = tx.type === "income" ? "var(--green)" : tx.type === "transfer" ? "#e9d5ff" : "var(--red)";
      side.appendChild(element("div", `${tx.type === "income" ? "+" : tx.type === "transfer" ? "↔" : "−"} ${money(tx.amount)}`));
      const actions = element("div", undefined, "actions");
      actions.append(makeButton("Edit", "edit-transaction", tx.id));
      actions.append(makeButton("Delete", "delete-transaction", tx.id, "small-action delete"));
      side.appendChild(actions);
      item.append(main, side);
      container.appendChild(item);
    }
  }

  function renderCharts() {
    const type = byId("chartType").value;
    const totals = new Map();
    for (const tx of state.transactions) {
      if (tx.type === type) totals.set(tx.category, (totals.get(tx.category) || 0) + Number(tx.amount));
    }
    const rows = Array.from(totals.entries()).sort((a, b) => b[1] - a[1]);
    const container = byId("categoryChart");
    container.replaceChildren();
    if (!rows.length) {
      appendEmpty(container, `No ${type} data yet.`);
      return;
    }
    const largest = rows[0][1] || 1;
    for (const [category, amount] of rows) {
      const row = element("div", undefined, "bar-row");
      const bar = element("div", undefined, "bar-track");
      const fill = element("div", undefined, "bar-value");
      fill.style.width = `${Math.max(1, amount / largest * 100)}%`;
      bar.appendChild(fill);
      row.append(element("span", category), bar, element("strong", money(amount, 0), "bar-total"));
      container.appendChild(row);
    }
  }

  function renderCategoryBudgets() {
    const container = byId("categoryBudgets");
    container.replaceChildren();
    const spend = new Map();
    for (const tx of state.transactions) {
      if (tx.type === "expense" && tx.date.startsWith(currentMonth())) {
        spend.set(tx.category, (spend.get(tx.category) || 0) + Number(tx.amount));
      }
    }
    const entries = Object.entries(state.categoryBudgets).sort(([a], [b]) => a.localeCompare(b));
    if (!entries.length) return appendEmpty(container, "No category limits set yet.");
    for (const [category, limit] of entries) {
      const amount = spend.get(category) || 0;
      const row = element("div", undefined, "entry");
      const info = element("div", undefined, "entry-main");
      info.append(element("strong", category));
      info.append(element("div", `${money(amount, 0)} / ${money(limit, 0)} • ${amount > limit ? `Over by ${money(amount - limit, 0)}` : `${money(limit - amount, 0)} left`}`, "entry-meta"));
      const bar = element("div", undefined, "progress");
      const fill = element("div", undefined, "progress-fill");
      fill.style.width = `${limit > 0 ? Math.min(100, amount / limit * 100) : 0}%`;
      fill.classList.toggle("over", amount > limit);
      bar.appendChild(fill);
      info.appendChild(bar);
      row.append(info, makeButton("Remove", "delete-budget", category, "small-action delete"));
      container.appendChild(row);
    }
  }

  function renderCustomCategories() {
    const container = byId("customCategories");
    container.replaceChildren();
    for (const [type, categories] of [["Expense", state.expenseCategories], ["Income", state.incomeCategories]]) {
      const row = element("div", `${type}: ${categories.map((category) => `${category.icon || "*"} ${category.name}`).join(", ")}`, "muted");
      row.style.marginTop = "8px";
      container.appendChild(row);
    }
  }

  function renderRecurring() {
    const container = byId("recurringList");
    container.replaceChildren();
    const rules = [...state.recurringRules].sort((a, b) => a.day - b.day || a.category.localeCompare(b.category));
    if (!rules.length) return appendEmpty(container, "No recurring rules yet.");
    for (const rule of rules) {
      const row = element("div", undefined, "entry");
      const info = element("div", undefined, "entry-main");
      info.append(element("strong", `${rule.category} (${rule.type})`));
      info.append(element("div", `Day ${rule.day} • ${rule.account} • ${money(rule.amount, 0)}${rule.note ? ` • ${rule.note}` : ""}`, "entry-meta"));
      const actions = element("div", " ", "actions");
      actions.append(makeButton("Edit", "edit-recurring", rule.id));
      actions.append(makeButton("Delete", "delete-recurring", rule.id, "small-action delete"));
      row.append(info, actions);
      container.appendChild(row);
    }
  }

  function renderGoals() {
    const container = byId("goalList");
    container.replaceChildren();
    if (!state.goals.length) return appendEmpty(container, "No savings goals yet.");
    for (const goal of state.goals) {
      const row = element("div", undefined, "entry");
      const info = element("div", undefined, "entry-main");
      info.append(element("strong", goal.title));
      const percent = goal.targetAmount > 0 ? Math.min(100, goal.savedAmount / goal.targetAmount * 100) : 0;
      info.append(element("div", `${money(goal.savedAmount, 0)} / ${money(goal.targetAmount, 0)} (${Math.round(percent)}%)`, "entry-meta"));
      const bar = element("div", " ", "progress");
      const fill = element("div", " ", "progress-fill");
      fill.style.width = `${percent}%`;
      bar.appendChild(fill);
      info.appendChild(bar);
      const actions = element("div", undefined, "actions");
      actions.append(makeButton("Add savings", "topup-goal", goal.id));
      actions.append(makeButton("Edit", "edit-goal", goal.id));
      actions.append(makeButton("Delete", "delete-goal", goal.id, "small-action delete"));
      row.append(info, actions);
      container.appendChild(row);
    }
  }

  function renderSettings() {
    byId("monthlyBudgetInput").value = state.monthlyLimit;
    byId("openingCash").value = state.openingBalances.Cash || 0;
    byId("openingBank").value = state.openingBalances.Bank || 0;
    byId("openingCard").value = state.openingBalances["Card/Wallet"] || 0;
    byId("openingSavings").value = state.openingBalances.Savings || 0;
    fillSelect(byId("recurringAccount"), ACCOUNTS.map((account) => ({ value: account, label: account })), "Bank");
    renderCategoryBudgets();
    renderCustomCategories();
    renderRecurring();
    renderGoals();
  }

  function render() {
    renderHome();
    renderCharts();
    renderSettings();
    renderAccountChoices();
    const params = new URLSearchParams(location.search);
    const tab = ["home", "charts", "more"].includes(params.get("tab")) ? params.get("tab") : "home";
    byId("homeTab").classList.toggle("hidden", tab !== "home");
    byId("chartsTab").classList.toggle("hidden", tab !== "charts");
    byId("moreTab").classList.toggle("hidden", tab !== "more");
    document.querySelectorAll(".nav button").forEach((button) => {
      button.classList.toggle("active", button.dataset.tab === tab);
    });
  }

  function addTransaction(source, tx) {
    source.transactions.push(tx);
    if (tx.type === "transfer" && tx.goalId) {
      const goal = source.goals.find((item) => item.id === tx.goalId);
      if (goal) goal.savedAmount += Number(tx.amount);
    }
  }

  function resetTransactionForm() {
    byId("transactionForm").reset();
    byId("transactionId").value = "";
    byId("transactionDate").value = localDate();
    byId("transactionGoal").value = "";
    byId("entryTitle").textContent = "Add a transaction";
    byId("saveTransaction").textContent = "Save transaction";
    byId("cancelEdit").classList.add("hidden");
    renderAccountChoices();
  }

  function editTransaction(id) {
    const tx = state.transactions.find((item) => item.id === id);
    if (!tx) return showStatus("That transaction could not be found.", true);
    byId("transactionId").value = tx.id;
    byId("transactionType").value = tx.type;
    byId("transactionDate").value = tx.date;
    renderAccountChoices();
    const fromBase = baseAccount(tx.account);
    byId("fromAccount").value = fromBase;
    byId("fromTag").value = tx.account === fromBase ? "" : tx.account.slice(fromBase.length).replace(/^\s*\(|\)$/g, "");
    if (tx.type === "transfer") {
      const toBase = baseAccount(tx.toAccount);
      byId("toAccount").value = toBase;
      byId("toTag").value = tx.toAccount === toBase ? "" : tx.toAccount.slice(toBase.length).replace(/^\s*\(|\)$/g, "");
    }
    byId("transactionCategory").value = tx.category;
    byId("transactionAmount").value = tx.amount;
    byId("transactionNote").value = tx.note || "";
    byId("transactionGoal").value = "";
    byId("entryTitle").textContent = "Edit transaction";
    byId("saveTransaction").textContent = "Update transaction";
    byId("cancelEdit").classList.remove("hidden");
    byId("entryPanel").scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function csvSafe(value) {
    const text = value == null ? "" : String(value);
    return /^[\t\r=+\-@]/.test(text.trimStart()) ? `'${text}` : text;
  }

  function exportCsv() {
    const rows = [["Type", "Category", "From account", "To account", "Amount", "Date", "Note"]];
    const items = [...state.transactions].sort((a, b) => b.date.localeCompare(a.date));
    for (const tx of items) {
      rows.push([tx.type, tx.category, tx.account, tx.toAccount || "", Number(tx.amount), tx.date, tx.note || ""].map(csvSafe));
    }
    const csv = "\uFEFF" + rows.map((row) => row.map((field) => `"${String(field).replaceAll('"', '""')}"`).join(",")).join("\r\n");
    downloadFile("budget-transactions.csv", csv, "text/csv;charset=utf-8");
  }

  function downloadFile(name, content, type) {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function applyRecurringRules() {
    const today = new Date();
    const day = today.getDate();
    const monthKey = currentMonth();
    const due = state.recurringRules.filter((rule) => rule.lastApplied !== monthKey && rule.day <= day);
    if (!due.length || storageUnavailable) return;
    updateState((next) => {
      for (const rule of due) {
        next.transactions.push({
          id: createId(), type: rule.type, category: rule.category, account: rule.account,
          toAccount: "", amount: Number(rule.amount), date: localDate(), note: rule.note || "Recurring", goalId: null
        });
        const savedRule = next.recurringRules.find((item) => item.id === rule.id);
        if (savedRule) savedRule.lastApplied = monthKey;
      }
    });
  }

  function editRecurring(id) {
    const rule = state.recurringRules.find((item) => item.id === id);
    if (!rule) return showStatus("That recurring rule could not be found.", true);
    byId("recurringId").value = rule.id;
    byId("recurringType").value = rule.type;
    byId("recurringCategory").value = rule.category;
    byId("recurringAmount").value = rule.amount;
    byId("recurringDay").value = rule.day;
    byId("recurringAccount").value = rule.account;
    byId("recurringNote").value = rule.note || "";
    byId("saveRecurring").textContent = "Save rule";
    byId("cancelRecurring").classList.remove("hidden");
    byId("recurringForm").scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function resetRecurringForm() {
    byId("recurringForm").reset();
    byId("recurringId").value = "";
    byId("saveRecurring").textContent = "Add rule";
    byId("cancelRecurring").classList.add("hidden");
  }

  function editGoal(id) {
    const goal = state.goals.find((item) => item.id === id);
    if (!goal) return showStatus("That savings goal could not be found.", true);
    byId("goalId").value = goal.id;
    byId("goalTitle").value = goal.title;
    byId("goalTarget").value = goal.targetAmount;
    byId("goalSaved").value = goal.savedAmount;
    byId("saveGoal").textContent = "Save goal";
    byId("cancelGoal").classList.remove("hidden");
    byId("goalForm").scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function resetGoalForm() {
    byId("goalForm").reset();
    byId("goalId").value = "";
    byId("goalSaved").value = "0";
    byId("saveGoal").textContent = "Add goal";
    byId("cancelGoal").classList.add("hidden");
  }

  function handleAction(button) {
    const action = button.dataset.action;
    const id = button.dataset.id;
    if (action === "edit-transaction") return editTransaction(id);
    if (action === "delete-transaction") {
      if (!window.confirm("Delete this transaction?")) return;
      return updateState((next) => { next.transactions = next.transactions.filter((tx) => tx.id !== id); });
    }
    if (action === "delete-budget") {
      if (!window.confirm(`Remove the ${id} spending limit?`)) return;
      return updateState((next) => { delete next.categoryBudgets[id]; });
    }
    if (action === "edit-recurring") return editRecurring(id);
    if (action === "delete-recurring") {
      if (!window.confirm("Delete this recurring rule?")) return;
      return updateState((next) => { next.recurringRules = next.recurringRules.filter((rule) => rule.id !== id); });
    }
    if (action === "edit-goal") return editGoal(id);
    if (action === "delete-goal") {
      if (!window.confirm("Delete this savings goal? Linked transactions will remain.")) return;
      return updateState((next) => { next.goals = next.goals.filter((goal) => goal.id !== id); });
    }
    if (action === "topup-goal") {
      const rawAmount = window.prompt("How much do you want to add to this goal? (Rs.)");
      if (rawAmount === null) return;
      const amount = Number(rawAmount);
      if (!Number.isFinite(amount) || amount <= 0) return showStatus("Enter an amount greater than zero.", true);
      const fromAccount = window.prompt("Take the amount from Cash or Bank?", "Bank");
      if (fromAccount === null) return;
      if (!["Cash", "Bank"].includes(fromAccount)) return showStatus("Choose Cash or Bank as the source account.", true);
      const syncAccount = window.confirm("Also record this as a transfer into Savings?");
      return updateState((next) => {
        const goal = next.goals.find((item) => item.id === id);
        if (!goal) return;
        goal.savedAmount += amount;
        if (syncAccount) {
          next.transactions.push({
            id: createId(), type: "transfer", category: "Transfer", account: fromAccount,
            toAccount: accountWithSource("Savings", fromAccount), amount, date: localDate(),
            note: `Top-up: ${goal.title}`, goalId: goal.id
          });
        }
      });
    }
  }

  function setTab(tab) {
    const params = new URLSearchParams(location.search);
    params.set("tab", tab);
    history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
    render();
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  byId("transactionDate").value = localDate();
  state = loadState();
  render();
  applyRecurringRules();

  document.querySelectorAll(".nav button").forEach((button) => {
    button.addEventListener("click", () => setTab(button.dataset.tab));
  });
  byId("editBudgetShortcut").addEventListener("click", () => {
    setTab("more");
    byId("monthlyBudgetInput").focus();
  });
  byId("transactionType").addEventListener("change", renderAccountChoices);
  byId("fromAccount").addEventListener("change", updateTransferDetails);
  byId("toAccount").addEventListener("change", updateTransferDetails);
  byId("searchEntries").addEventListener("input", renderTransactions);
  byId("filterType").addEventListener("change", renderTransactions);
  byId("filterCategory").addEventListener("change", renderTransactions);
  byId("chartType").addEventListener("change", renderCharts);
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    if (button) handleAction(button);
  });

  byId("transactionForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const type = byId("transactionType").value;
    const amount = Number(byId("transactionAmount").value);
    if (!Number.isFinite(amount) || amount <= 0) return showStatus("Enter an amount greater than zero.", true);
    const from = byId("fromAccount").value;
    const to = byId("toAccount").value;
    if (type === "transfer" && from === to) return showStatus("Choose two different accounts for a transfer.", true);
    if ((type === "expense" || type === "transfer") && from === "Savings" &&
        !window.confirm(`This will take ${money(amount)} from Savings. Continue?`)) return;
    const txId = byId("transactionId").value;
    const existing = txId ? state.transactions.find((item) => item.id === txId) : null;
    const goalId = existing ? (existing.goalId || null)
      : type === "transfer" && to === "Savings" ? byId("transactionGoal").value || null : null;
    const tx = {
      id: txId || createId(),
      type,
      category: type === "transfer" ? "Transfer" : byId("transactionCategory").value,
      account: formatAccount(from, byId("fromTag").value),
      toAccount: type === "transfer"
        ? (to === "Savings" ? accountWithSource("Savings", ["Cash", "Bank"].includes(from) ? from : "Bank")
          : formatAccount(to, byId("toTag").value))
        : "",
      amount,
      date: byId("transactionDate").value,
      note: byId("transactionNote").value.trim(),
      goalId
    };
    const wasEditing = Boolean(txId);
    const saved = updateState((next) => {
      if (wasEditing) {
        next.transactions = next.transactions.map((item) => item.id === txId ? tx : item);
      } else {
        addTransaction(next, tx);
      }
    });
    if (saved) {
      resetTransactionForm();
      showStatus(wasEditing ? "Transaction updated." : "Transaction saved.");
    }
  });
  byId("cancelEdit").addEventListener("click", resetTransactionForm);

  byId("monthlyBudgetForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const amount = Number(byId("monthlyBudgetInput").value);
    if (!Number.isFinite(amount) || amount <= 0) return showStatus("Enter a limit greater than zero.", true);
    if (updateState((next) => { next.monthlyLimit = amount; })) showStatus("Monthly limit saved.");
  });
  byId("categoryBudgetForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const category = byId("budgetCategory").value;
    const amount = Number(byId("categoryLimit").value);
    if (!state.expenseCategories.some((item) => item.name === category) ||
        !Number.isFinite(amount) || amount <= 0) {
      return showStatus("Choose an expense category and enter a limit greater than zero.", true);
    }
    if (updateState((next) => { next.categoryBudgets[category] = amount; })) {
      byId("categoryLimit").value = "";
      showStatus("Category limit saved.");
    }
  });
  byId("openingBalancesForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const values = {
      Cash: Number(byId("openingCash").value),
      Bank: Number(byId("openingBank").value),
      "Card/Wallet": Number(byId("openingCard").value),
      Savings: Number(byId("openingSavings").value)
    };
    if (Object.values(values).some((amount) => !Number.isFinite(amount))) {
      return showStatus("Enter valid starting balances.", true);
    }
    if (updateState((next) => { next.openingBalances = values; })) showStatus("Starting balances saved.");
  });
  byId("categoryForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const type = byId("newCategoryType").value;
    const name = byId("newCategoryName").value.trim();
    const icon = byId("newCategoryIcon").value.trim() || "*";
    if (!name) return showStatus("Enter a category name.", true);
    const current = type === "income" ? state.incomeCategories : state.expenseCategories;
    if (current.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      return showStatus("That category already exists.", true);
    }
    if (updateState((next) => {
      (type === "income" ? next.incomeCategories : next.expenseCategories).push({ name, icon });
    })) {
      byId("categoryForm").reset();
      byId("newCategoryIcon").value = "*";
      showStatus("Category added.");
    }
  });

  byId("recurringForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const id = byId("recurringId").value;
    const amount = Number(byId("recurringAmount").value);
    const day = Number(byId("recurringDay").value);
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(day) || day < 1 || day > 28) {
      return showStatus("Enter a positive amount and a day from 1 to 28.", true);
    }
    const rule = {
      id: id || createId(),
      type: byId("recurringType").value,
      category: byId("recurringCategory").value.trim(),
      amount,
      day,
      account: byId("recurringAccount").value,
      note: byId("recurringNote").value.trim(),
      lastApplied: id ? (state.recurringRules.find((item) => item.id === id)?.lastApplied || "") : ""
    };
    const saved = updateState((next) => {
      if (id) next.recurringRules = next.recurringRules.map((item) => item.id === id ? rule : item);
      else next.recurringRules.push(rule);
    });
    if (saved) {
      resetRecurringForm();
      showStatus(id ? "Recurring rule updated." : "Recurring rule added.");
    }
  });
  byId("cancelRecurring").addEventListener("click", resetRecurringForm);

  byId("goalForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const id = byId("goalId").value;
    const targetAmount = Number(byId("goalTarget").value);
    const savedAmount = Number(byId("goalSaved").value);
    const title = byId("goalTitle").value.trim();
    if (!title || !Number.isFinite(targetAmount) || targetAmount <= 0 ||
        !Number.isFinite(savedAmount) || savedAmount < 0) {
      return showStatus("Enter a goal name, a positive target, and a valid saved amount.", true);
    }
    const goal = { id: id || createId(), title, targetAmount, savedAmount };
    const saved = updateState((next) => {
      if (id) next.goals = next.goals.map((item) => item.id === id ? goal : item);
      else next.goals.push(goal);
    });
    if (saved) {
      resetGoalForm();
      showStatus(id ? "Savings goal updated." : "Savings goal added.");
    }
  });
  byId("cancelGoal").addEventListener("click", resetGoalForm);

  byId("exportCsv").addEventListener("click", exportCsv);
  byId("toggleSummary").addEventListener("click", () => {
    const report = byId("summaryReport");
    const show = report.classList.contains("hidden");
    report.classList.toggle("hidden", !show);
    byId("toggleSummary").textContent = show ? "Hide summary" : "Show summary";
  });
  byId("copySummary").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(summaryText());
      showStatus("Summary copied.");
    } catch (error) {
      showStatus(`Could not copy the summary: ${error.message}`, true);
    }
  });
  byId("downloadBackup").addEventListener("click", () => {
    downloadFile("budget-tracker-backup.json", JSON.stringify({
      app: "budget-tracker", version: 1, exportedAt: new Date().toISOString(), state
    }, null, 2), "application/json");
  });
  byId("chooseBackup").addEventListener("click", () => byId("backupFile").click());
  byId("backupFile").addEventListener("change", (event) => {
    const file = event.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const backup = JSON.parse(String(reader.result));
        if (backup.app !== "budget-tracker" || backup.version !== 1) {
          throw new Error("This is not a supported Budget Tracker backup.");
        }
        const restored = validateState(backup.state);
        if (!window.confirm("Replace the data in this browser with the selected backup?")) return;
        if (saveState(restored)) showStatus("Backup restored.");
      } catch (error) {
        showStatus(`Could not restore the backup: ${error.message}`, true);
      } finally {
        event.target.value = "";
      }
    };
    reader.onerror = () => showStatus("Could not read the selected backup file.", true);
    reader.readAsText(file);
  });
  byId("clearData").addEventListener("click", () => {
    if (!window.confirm("Permanently remove transactions, recurring rules, and savings goals from this browser?")) return;
    if (updateState((next) => {
      next.transactions = [];
      next.recurringRules = [];
      next.goals = [];
    })) showStatus("Tracked activity deleted. Other settings were kept.");
  });
})();
