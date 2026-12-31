(() => {
  "use strict";

  const STORAGE_KEY = "budget-tracker-static-v1";
  const USER_STORAGE_PREFIX = `${STORAGE_KEY}-user-`;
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
    bankDetails: { name: "", accountNumber: "" },
    monthlyLimit: 50000,
    expenseCategories: DEFAULT_EXPENSES,
    incomeCategories: DEFAULT_INCOME,
    categoryBudgets: {},
    recurringRules: [],
    goals: []
  };

  let state;
  let showAllTransactions = false;
  let storageUnavailable = false;
  let statusTimer;
  let cloudClient = null;
  let activeUser = null;
  let activeStorageKey = STORAGE_KEY;
  let cloudVersion = 0;
  let cloudConflict = false;
  let pendingCloudState = null;
  let cloudSaveInProgress = false;
  let localImportState = null;
  let loadingUserId = null;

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

  function showStatus(message, isError = false, context = null) {
    const status = byId("status");
    if (context) context.insertAdjacentElement("afterend", status);
    else byId("storageNotice").insertAdjacentElement("afterend", status);
    status.textContent = message;
    status.className = `status visible${context ? " inline" : ""} ${isError ? "error" : "success"}`;
    window.clearTimeout(statusTimer);
    statusTimer = window.setTimeout(() => status.classList.remove("visible"), 6000);
  }

  function validateState(value) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("The saved data is not a valid Budget Tracker backup.");
    }
    if (value.bankDetails === undefined) {
      const migrated = clone(DEFAULT_STATE);
      Object.assign(migrated, value);
      value = migrated;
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
    if (!value.bankDetails || typeof value.bankDetails !== "object" || Array.isArray(value.bankDetails) ||
        typeof value.bankDetails.name !== "string" || value.bankDetails.name.length > 80 ||
        typeof value.bankDetails.accountNumber !== "string" || value.bankDetails.accountNumber.length > 34) {
      throw new Error("The saved bank details are invalid.");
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

  function readStoredState(key) {
    const saved = localStorage.getItem(key);
    return {
      exists: saved !== null,
      state: saved === null ? clone(DEFAULT_STATE) : validateState(JSON.parse(saved))
    };
  }

  function readStoredCandidate(key, label) {
    try {
      return readStoredState(key);
    } catch (error) {
      showStatus(`Could not read ${label}: ${error.message}. It will not be imported.`, true);
      return { exists: false, state: clone(DEFAULT_STATE) };
    }
  }

  function hasUserData(value) {
    return JSON.stringify(value) !== JSON.stringify(DEFAULT_STATE);
  }

  function statesMatch(left, right) {
    return JSON.stringify(left) === JSON.stringify(right);
  }

  function loadState() {
    try {
      return readStoredState(activeStorageKey).state;
    } catch (error) {
      storageUnavailable = true;
      byId("transactionForm").querySelectorAll("input, select, button").forEach((item) => {
        item.disabled = true;
      });
      showStatus(`Could not load this browser's saved data: ${error.message}`, true);
      return clone(DEFAULT_STATE);
    }
  }

  function saveState(nextState, statusContext = null) {
    if (cloudConflict) {
      showStatus("Resolve the cloud conflict before replacing saved data. Download a backup or load the cloud copy first.", true, statusContext);
      return false;
    }
    try {
      validateState(nextState);
      localStorage.setItem(activeStorageKey, JSON.stringify(nextState));
    } catch (error) {
      showStatus(`Could not save your changes: ${error.message}`, true, statusContext);
      return false;
    }
    state = nextState;
    storageUnavailable = false;
    render();
    if (activeUser) queueCloudSave(nextState);
    return true;
  }

  function updateState(change, statusContext = null) {
    if (cloudConflict) {
      showStatus("Cloud data changed on another device. Download a backup or load the cloud copy before editing.", true, statusContext);
      return false;
    }
    if (storageUnavailable) {
      showStatus("Browser storage is unavailable. Changes were not saved.", true, statusContext);
      return false;
    }
    const next = clone(state);
    change(next);
    return saveState(next, statusContext);
  }

  function setSyncStatus(message, stateName = "") {
    const indicator = byId("syncIndicator");
    indicator.textContent = message;
    indicator.className = `sync-indicator${stateName ? ` ${stateName}` : ""}`;
  }

  function setSyncActions(visible, showReload = false) {
    byId("syncActions").classList.toggle("hidden", !visible);
    byId("reloadCloud").classList.toggle("hidden", !showReload);
  }

  function queueCloudSave(nextState) {
    pendingCloudState = clone(nextState);
    setSyncStatus("Saving to your account…");
    setSyncActions(false);
    void flushCloudQueue();
  }

  async function flushCloudQueue() {
    if (!activeUser || !pendingCloudState || cloudSaveInProgress || cloudConflict) return;
    cloudSaveInProgress = true;
    const snapshot = pendingCloudState;
    pendingCloudState = null;
    try {
      const { data, error } = await cloudClient.rpc("save_budget_state", {
        p_state: snapshot,
        p_expected_version: cloudVersion
      });
      if (error) throw error;
      if (data === null) {
        if (!pendingCloudState) pendingCloudState = snapshot;
        cloudConflict = true;
        setSyncStatus("Not synced: this account was changed on another device.", "problem");
        setSyncActions(true, true);
        showStatus("Your latest edits are still saved in this browser, but another device changed the cloud copy. Download a backup before loading that copy.", true);
        return;
      }
      cloudVersion = Number(data);
      setSyncStatus("Synced to your account.", "synced");
      setSyncActions(false);
    } catch (error) {
      if (!pendingCloudState) pendingCloudState = snapshot;
      setSyncStatus("Could not sync. Your browser copy is safe; retry when online.", "problem");
      setSyncActions(true);
      showStatus(`Cloud save failed: ${error.message}`, true);
    } finally {
      cloudSaveInProgress = false;
      if (pendingCloudState && activeUser && !cloudConflict &&
          byId("syncIndicator").textContent === "Saving to your account…") {
        void flushCloudQueue();
      }
    }
  }

  function showSignedOut() {
    activeUser = null;
    activeStorageKey = STORAGE_KEY;
    cloudVersion = 0;
    cloudConflict = false;
    pendingCloudState = null;
    localImportState = null;
    byId("authSignedOut").classList.remove("hidden");
    byId("authSignedIn").classList.add("hidden");
    byId("localImport").classList.add("hidden");
    byId("trackerContent").classList.add("hidden");
    byId("mainNav").classList.add("hidden");
  }

  async function loadCloudProfile(user) {
    const userKey = `${USER_STORAGE_PREFIX}${user.id}`;
    const { data: row, error } = await cloudClient.from("budget_data")
      .select("state, version")
      .eq("user_id", user.id)
      .maybeSingle();
    if (error) throw error;
    const deviceCopy = readStoredCandidate(STORAGE_KEY, "this browser's local data");
    const cachedCopy = row ? null : readStoredCandidate(userKey, "this account's browser cache");

    activeUser = user;
    activeStorageKey = userKey;
    cloudConflict = false;
    pendingCloudState = null;
    localImportState = null;
    byId("signedInEmail").textContent = user.email || "Signed in";
    byId("authSignedOut").classList.add("hidden");
    byId("authSignedIn").classList.remove("hidden");
    byId("trackerContent").classList.remove("hidden");
    byId("mainNav").classList.remove("hidden");
    byId("passwordUpdateForm").classList.add("hidden");
    setSyncActions(false);

    if (row) {
      state = validateState(row.state);
      cloudVersion = Number(row.version);
      if (deviceCopy.exists && hasUserData(deviceCopy.state) && !statesMatch(deviceCopy.state, state)) {
        localImportState = deviceCopy.state;
        byId("localImport").classList.remove("hidden");
      } else {
        byId("localImport").classList.add("hidden");
      }
      localStorage.setItem(activeStorageKey, JSON.stringify(state));
      setSyncStatus("Your cloud data is loaded.");
      render();
      if (localImportState) {
        showStatus("Cloud data loaded. Different data from this browser is kept separate until you choose to import it.");
      }
    } else {
      state = hasUserData(cachedCopy.state) ? cachedCopy.state
        : hasUserData(deviceCopy.state) ? deviceCopy.state : clone(DEFAULT_STATE);
      cloudVersion = 0;
      localStorage.setItem(activeStorageKey, JSON.stringify(state));
      render();
      const { data: savedVersion, error: saveError } = await cloudClient.rpc("save_budget_state", {
        p_state: state,
        p_expected_version: 0
      });
      if (saveError) throw saveError;
      if (savedVersion === null) {
        const { data: concurrentRow, error: readError } = await cloudClient.from("budget_data")
          .select("state, version")
          .eq("user_id", user.id)
          .maybeSingle();
        if (readError) throw readError;
        if (!concurrentRow) throw new Error("Could not initialize your cloud data. Please sign out and try again.");
        state = validateState(concurrentRow.state);
        cloudVersion = Number(concurrentRow.version);
        localStorage.setItem(activeStorageKey, JSON.stringify(state));
        render();
      } else {
        cloudVersion = Number(savedVersion);
        setSyncStatus("Your data is synced to your account.", "synced");
      }
      if (deviceCopy.exists && hasUserData(deviceCopy.state) && !statesMatch(deviceCopy.state, state)) {
        localImportState = deviceCopy.state;
        byId("localImport").classList.remove("hidden");
      }
      if (hasUserData(state) && statesMatch(state, deviceCopy.state)) {
        showStatus("Your existing data on this device was added to your new cloud account.");
      }
      applyRecurringRules();
    }
  }

  async function activateCloudSession(session) {
    const user = session && session.user;
    if (!user) {
      showSignedOut();
      return;
    }
    if (activeUser && activeUser.id === user.id) return;
    if (loadingUserId === user.id) return;
    loadingUserId = user.id;
    setSyncStatus("Loading your saved data…");
    try {
      await loadCloudProfile(user);
      if (session.event === "PASSWORD_RECOVERY") byId("passwordUpdateForm").classList.remove("hidden");
      applyRecurringRules();
    } catch (error) {
      showSignedOut();
      showStatus(`Could not load cloud data: ${error.message}. Check that the database setup was completed.`, true);
    } finally {
      loadingUserId = null;
    }
  }

  function initializeCloud() {
    const settings = window.BUDGET_TRACKER_SUPABASE || {};
    const publicKey = settings.anonKey || settings.publishableKey;
    if (!settings.url && !publicKey) return false;
    if (!settings.url || !publicKey) {
      showStatus("Online accounts haven't been set up yet. Your data will stay saved on this device.", true);
      return false;
    }
    if (!window.supabase || typeof window.supabase.createClient !== "function") {
      showStatus("Account sign-in couldn't be loaded. Check your internet connection; your data is still saved on this device.", true);
      return false;
    }
    try {
      cloudClient = window.supabase.createClient(settings.url, publicKey);
    } catch (error) {
      showStatus("Account sign-in setup is invalid. Contact the app owner.", true);
      return false;
    }

    byId("storageNotice").textContent = "Your budget can sync across devices when you sign in. Use a strong password and sign out on shared devices.";
    byId("accountPanel").classList.remove("hidden");
    byId("trackerContent").classList.add("hidden");
    byId("mainNav").classList.add("hidden");
    cloudClient.auth.onAuthStateChange((event, session) => {
      window.setTimeout(() => {
        if (event === "SIGNED_OUT") {
          showSignedOut();
        } else {
          activateCloudSession({ ...session, event });
        }
      }, 0);
    });
    cloudClient.auth.getSession().then(({ data, error }) => {
      if (error) throw error;
      activateCloudSession(data.session);
    }).catch((error) => showStatus(`Could not check your sign-in: ${error.message}`, true));
    return true;
  }

  async function retryCloudSave() {
    if (!activeUser || !pendingCloudState) return;
    try {
      const { data: row, error } = await cloudClient.from("budget_data")
        .select("state, version")
        .eq("user_id", activeUser.id)
        .maybeSingle();
      if (error) throw error;
      if (row && Number(row.version) !== cloudVersion) {
        if (statesMatch(validateState(row.state), pendingCloudState)) {
          cloudVersion = Number(row.version);
          pendingCloudState = null;
          setSyncStatus("Synced to your account.", "synced");
          setSyncActions(false);
          return;
        }
        cloudConflict = true;
        setSyncStatus("Not synced: this account was changed on another device.", "problem");
        setSyncActions(true, true);
        return;
      }
      setSyncStatus("Retrying cloud save…");
      await flushCloudQueue();
    } catch (error) {
      showStatus(`Could not retry cloud sync: ${error.message}`, true);
    }
  }

  function downloadUnsyncedBackup() {
    const backupState = pendingCloudState || state;
    downloadFile("budget-tracker-unsynced-backup.json", JSON.stringify({
      app: "budget-tracker", version: 1, exportedAt: new Date().toISOString(), state: backupState
    }, null, 2), "application/json");
  }

  async function reloadCloudCopy() {
    if (!activeUser || !window.confirm("Download a backup of this browser's unsynced data before replacing it with the cloud copy?")) return;
    if (pendingCloudState) {
      downloadFile("budget-tracker-unsynced-backup.json", JSON.stringify({
        app: "budget-tracker", version: 1, exportedAt: new Date().toISOString(), state: pendingCloudState
      }, null, 2), "application/json");
    }
    try {
      const { data: row, error } = await cloudClient.from("budget_data")
        .select("state, version")
        .eq("user_id", activeUser.id)
        .single();
      if (error) throw error;
      state = validateState(row.state);
      cloudVersion = Number(row.version);
      pendingCloudState = null;
      cloudConflict = false;
      localStorage.setItem(activeStorageKey, JSON.stringify(state));
      setSyncStatus("Cloud copy loaded.", "synced");
      setSyncActions(false);
      render();
    } catch (error) {
      showStatus(`Could not load cloud data: ${error.message}`, true);
    }
  }

  async function importDeviceData() {
    if (!localImportState || !window.confirm("Replace this account's cloud data with the data currently stored on this device?")) return;
    state = clone(localImportState);
    localImportState = null;
    byId("localImport").classList.add("hidden");
    if (saveState(state)) showStatus("Device data selected. Cloud sync is starting.");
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

  function displayAccount(label) {
    const base = baseAccount(label);
    if (base === "Savings" && label.startsWith("Savings (Bank")) {
      return `Savings (${displayAccount(label.slice("Savings (".length, -1))})`;
    }
    if (base !== "Bank") return label;
    const nickname = label === base ? "" : label.slice(base.length + 2, -1).trim();
    const name = state.bankDetails.name.trim();
    const accountNumber = state.bankDetails.accountNumber.replace(/[^a-zA-Z0-9]/g, "");
    const details = [
      name,
      nickname && nickname.toLowerCase() !== name.toLowerCase() ? nickname : "",
      accountNumber ? `•••• ${accountNumber.slice(-4)}` : ""
    ].filter(Boolean);
    return details.length ? `Bank (${details.join(" · ")})` : "Bank";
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
      .map((account) => ({ value: account, label: displayAccount(account) }));
    fillSelect(byId("fromAccount"), fromItems, byId("fromAccount").value || "Cash");
    fillSelect(byId("toAccount"), ACCOUNTS.map((account) => ({ value: account, label: displayAccount(account) })),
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
    byId("monthlyBudgetText").textContent =
      `${monthExpenses > limit ? "Over limit" : percent >= 80 ? "Near limit" : "On track"}: ${money(monthExpenses, 0)} / ${money(limit, 0)} this month`;
    const nearLimit = monthExpenses <= limit && percent >= 80;
    byId("editBudgetShortcut").classList.toggle("warning", nearLimit);
    byId("editBudgetShortcut").classList.toggle("over", monthExpenses > limit);
    byId("monthlyBudgetProgress").style.width = `${percent}%`;
    byId("monthlyBudgetProgress").classList.toggle("warning", nearLimit);
    byId("monthlyBudgetProgress").classList.toggle("over", monthExpenses > limit);
    byId("totalIncome").textContent = money(state.transactions.filter((tx) => tx.type === "income")
      .reduce((sum, tx) => sum + Number(tx.amount), 0));
    byId("totalExpense").textContent = money(state.transactions.filter((tx) => tx.type === "expense")
      .reduce((sum, tx) => sum + Number(tx.amount), 0));
    byId("currentBalance").textContent = money(totalBalance);
    renderSummaryReport(totalBalance);

    const accounts = byId("accountBalances");
    accounts.className = "account-summary-grid";
    accounts.replaceChildren();
    const accountStyles = {
      Cash: "acc-cash",
      Bank: "acc-bank",
      "Card/Wallet": "acc-card",
      Savings: "acc-savings"
    };
    for (const account of ACCOUNTS) {
      const card = element("div", undefined, `mini-card ${accountStyles[account]}`);
      card.append(element("div", displayAccount(account), "mini-label"), element("div", money(totals[account], 0), "mini-val"));
      accounts.appendChild(card);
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
    const dateScope = byId("searchDateScope").value;
    const matches = state.transactions.filter((tx) => {
      if (type !== "all" && tx.type !== type) return false;
      if (category !== "all" && tx.category !== category) return false;
      if (dateScope === "month" && !tx.date.startsWith(currentMonth())) return false;
      if (!search) return true;
      const fields = [tx.type, tx.category, tx.account, tx.toAccount, tx.date, tx.note].join(" ").toLowerCase();
      return fields.includes(search) || tx.date.startsWith(search);
    }).sort((a, b) => b.date.localeCompare(a.date) || b.id.localeCompare(a.id));
    byId("transactionCount").textContent = `(${matches.length})`;
    const showAllButton = byId("toggleAllTransactions");
    showAllButton.classList.toggle("hidden", matches.length <= 5);
    showAllButton.textContent = showAllTransactions ? "Show recent only" : "View all transactions";
    if (!matches.length) {
      appendEmpty(container, state.transactions.length ? "No entries match these filters." : "Your entries will appear here after you add one.");
      return;
    }
    const visibleMatches = showAllTransactions ? matches : matches.slice(0, 5);
    for (const tx of visibleMatches) {
      const duplicate = isDuplicate(tx, state.transactions);
      const item = element("article", undefined, `entry entry-${tx.type}${duplicate ? " duplicate" : ""}`);
      const main = element("div", undefined, "entry-main");
      const title = element("div", undefined, "entry-title-group");
      title.append(element("strong", tx.category, "entry-title"));
      title.append(element("span", tx.type, `badge ${tx.type}`));

      const amount = element("div", `${tx.type === "income" ? "+" : tx.type === "transfer" ? "↔" : "−"} ${money(tx.amount)}`, "entry-amount");
      amount.style.color = tx.type === "income" ? "var(--green)" : tx.type === "transfer" ? "#e9d5ff" : "var(--red)";
      const actions = element("details", undefined, "transaction-actions");
      const actionTrigger = element("summary", "⋮", "transaction-actions-trigger");
      actionTrigger.setAttribute("aria-label", `Actions for ${tx.category}`);
      const actionMenu = element("div", undefined, "transaction-action-menu");
      actionMenu.append(
        makeButton("Edit", "edit-transaction", tx.id, "transaction-menu-action"),
        makeButton("Delete", "delete-transaction", tx.id, "transaction-menu-action delete")
      );
      actions.append(actionTrigger, actionMenu);

      const topline = element("div", undefined, "entry-topline");
      topline.append(title, amount);

      const metadata = element("div", undefined, "entry-meta");
      const date = element("time", tx.date, "entry-date");
      date.dateTime = tx.date;
      metadata.append(
        element("span", tx.type === "transfer"
          ? `${displayAccount(tx.account)} → ${displayAccount(tx.toAccount)}`
          : displayAccount(tx.account), "entry-account"),
        element("span", "•", "entry-separator"),
        date,
        actions
      );
      const extra = element("div", undefined, "entry-extra");
      if (tx.note) extra.appendChild(element("span", tx.note, "entry-note"));
      if (duplicate) extra.appendChild(element("span", "Possible duplicate", "badge duplicate-label"));
      main.append(topline, metadata);
      if (extra.hasChildNodes()) main.appendChild(extra);
      item.appendChild(main);
      container.appendChild(item);
    }
  }

  function renderCharts() {
    const type = byId("chartType").value;
    byId("chartHeading").textContent = `${type === "income" ? "Income" : "Expense"} by Category`;
    byId("expenseChartButton").classList.toggle("active-expense", type === "expense");
    byId("incomeChartButton").classList.toggle("active-income", type === "income");
    const totals = new Map();
    for (const tx of state.transactions) {
      if (tx.type === type) totals.set(tx.category, (totals.get(tx.category) || 0) + Number(tx.amount));
    }
    const rows = Array.from(totals.entries()).sort((a, b) => b[1] - a[1]);
    const container = byId("categoryChart");
    const totalsContainer = byId("categoryTotals");
    container.replaceChildren();
    totalsContainer.replaceChildren();
    if (!rows.length) {
      appendEmpty(container, `No ${type} data yet.`);
      appendEmpty(totalsContainer, "No chart data available.");
      return;
    }
    const largest = rows[0][1] || 1;
    const palette = ["#38bdf8", "#a855f7", "#10b981", "#fbbf24", "#fb7185", "#22d3ee", "#f97316"];
    rows.forEach(([category, amount], index) => {
      const row = element("div", undefined, "bar-row");
      const bar = element("div", undefined, "bar-track");
      const fill = element("div", undefined, "bar-value");
      fill.style.width = `${Math.max(1, amount / largest * 100)}%`;
      fill.style.background = palette[index % palette.length];
      bar.appendChild(fill);
      row.append(element("span", category), bar, element("strong", money(amount, 0), "bar-total"));
      container.appendChild(row);
      const total = element("div", undefined, "entry");
      total.style.borderLeft = `4px solid ${palette[index % palette.length]}`;
      total.append(element("strong", category), element("strong", money(amount, 0)));
      totalsContainer.appendChild(total);
    });
    const axis = element("div", undefined, "chart-axis");
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      axis.appendChild(element("span", money(largest * fraction, 0)));
    }
    container.appendChild(axis);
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
      info.append(element("div", `Day ${rule.day} • ${displayAccount(rule.account)} • ${money(rule.amount, 0)}${rule.note ? ` • ${rule.note}` : ""}`, "entry-meta"));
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
      const row = element("div", undefined, "entry goal-card");
      const info = element("div", undefined, "entry-main");
      const heading = element("div", undefined, "row between wrap");
      heading.append(element("strong", goal.title));
      const actions = element("div", undefined, "actions");
      actions.append(makeButton("Edit", "edit-goal", goal.id));
      actions.append(makeButton("Delete", "delete-goal", goal.id, "small-action delete"));
      heading.appendChild(actions);
      const percent = goal.targetAmount > 0 ? Math.min(100, goal.savedAmount / goal.targetAmount * 100) : 0;
      info.appendChild(heading);
      info.append(element("div", `${money(goal.savedAmount, 0)} / ${money(goal.targetAmount, 0)} (${Math.round(percent)}%)`, "entry-meta"));
      const bar = element("div", " ", "progress");
      const fill = element("div", " ", "progress-fill");
      fill.style.width = `${percent}%`;
      fill.style.background = "linear-gradient(90deg, #a855f7, #22d3ee)";
      bar.appendChild(fill);
      info.appendChild(bar);
      const form = element("form", undefined, "goal-topup");
      form.dataset.goalId = goal.id;
      const amount = element("input");
      amount.className = "field";
      amount.name = "add_saved";
      amount.type = "number";
      amount.min = "0.01";
      amount.step = "0.01";
      amount.placeholder = "Add saving (Rs.)";
      amount.required = true;
      const source = element("select");
      source.className = "field";
      source.name = "from_account";
      for (const account of ["Bank", "Cash"]) {
        const option = element("option", account);
        option.value = account;
        source.appendChild(option);
      }
      const save = element("button", "+ Save", "button green");
      save.type = "submit";
      form.append(amount, source, save);
      const syncLabel = element("label", undefined, "goal-sync");
      const sync = element("input");
      sync.type = "checkbox";
      sync.name = "sync_account";
      sync.checked = true;
      syncLabel.append(sync, element("span", "Also record transfer to Savings account"));
      row.append(info, form);
      row.appendChild(syncLabel);
      container.appendChild(row);
    }
  }

  function renderSettings() {
    byId("monthlyBudgetInput").value = state.monthlyLimit;
    byId("openingCash").value = state.openingBalances.Cash || 0;
    byId("openingBank").value = state.openingBalances.Bank || 0;
    byId("openingCard").value = state.openingBalances["Card/Wallet"] || 0;
    byId("openingSavings").value = state.openingBalances.Savings || 0;
    byId("bankName").value = state.bankDetails.name;
    byId("bankAccountNumber").value = state.bankDetails.accountNumber;
    fillSelect(byId("recurringAccount"),
      ACCOUNTS.map((account) => ({ value: account, label: displayAccount(account) })), "Bank");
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
    const validTabs = ["home", "accounts", "charts", "budgets", "goals", "more"];
    const tab = validTabs.includes(params.get("tab")) ? params.get("tab") : "home";
    for (const name of validTabs) {
      const section = byId(name === "more" ? "moreTab" : `${name}Tab`);
      section.classList.toggle("hidden", name !== tab);
    }
    document.querySelectorAll(".nav button").forEach((button) => {
      button.classList.toggle("active", button.dataset.tab === tab);
      if (button.dataset.tab === tab) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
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
    byId("transactionAdvancedDetails").open = false;
    byId("transactionGoal").value = "";
    byId("entryTitle").textContent = "Quick Entry";
    byId("saveTransaction").textContent = "Save transaction";
    byId("cancelEdit").classList.add("hidden");
    renderAccountChoices();
    toggleQuickEntry(false);
  }

  function toggleQuickEntry(open) {
    byId("transactionForm").classList.toggle("hidden", !open);
    byId("toggleQuickEntry").textContent = open ? "Close" : "+ Add";
  }

  function editTransaction(id) {
    const tx = state.transactions.find((item) => item.id === id);
    if (!tx) return showStatus("That transaction could not be found.", true);
    toggleQuickEntry(true);
    byId("transactionAdvancedDetails").open = true;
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
    byId("recurringFormDetails").open = true;
    byId("recurringForm").scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function resetRecurringForm() {
    byId("recurringForm").reset();
    byId("recurringId").value = "";
    byId("saveRecurring").textContent = "Add rule";
    byId("cancelRecurring").classList.add("hidden");
    byId("recurringFormDetails").open = false;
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
    byId("goalFormDetails").open = true;
    byId("goalForm").scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function resetGoalForm() {
    byId("goalForm").reset();
    byId("goalId").value = "";
    byId("goalSaved").value = "0";
    byId("saveGoal").textContent = "Add goal";
    byId("cancelGoal").classList.add("hidden");
    byId("goalFormDetails").open = false;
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

  document.querySelectorAll(".nav button").forEach((button) => {
    button.addEventListener("click", () => setTab(button.dataset.tab));
  });
  byId("editBudgetShortcut").addEventListener("click", () => {
    setTab("budgets");
    byId("monthlyBudgetInput").focus();
  });
  byId("toggleQuickEntry").addEventListener("click", () => {
    toggleQuickEntry(byId("transactionForm").classList.contains("hidden"));
  });
  byId("transactionType").addEventListener("change", renderAccountChoices);
  byId("fromAccount").addEventListener("change", updateTransferDetails);
  byId("toAccount").addEventListener("change", updateTransferDetails);
  const renderFilteredTransactions = () => {
    showAllTransactions = Boolean(
      byId("searchEntries").value.trim() ||
      byId("searchDateScope").value !== "all" ||
      byId("filterType").value !== "all" ||
      byId("filterCategory").value !== "all"
    );
    renderTransactions();
  };
  byId("searchEntries").addEventListener("input", renderFilteredTransactions);
  byId("searchDateScope").addEventListener("change", renderFilteredTransactions);
  byId("filterType").addEventListener("change", renderFilteredTransactions);
  byId("filterCategory").addEventListener("change", renderFilteredTransactions);
  byId("resetFilters").addEventListener("click", () => {
    byId("searchEntries").value = "";
    byId("searchDateScope").value = "all";
    byId("filterType").value = "all";
    byId("filterCategory").value = "all";
    showAllTransactions = false;
    renderTransactions();
  });
  byId("toggleAllTransactions").addEventListener("click", () => {
    showAllTransactions = !showAllTransactions;
    renderTransactions();
  });
  byId("chartType").addEventListener("change", renderCharts);
  document.querySelectorAll("button[data-chart-type]").forEach((button) => {
    button.addEventListener("click", () => {
      byId("chartType").value = button.dataset.chartType;
      renderCharts();
    });
  });
  document.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    if (button) {
      const menu = button.closest("details.transaction-actions");
      if (menu) menu.open = false;
      handleAction(button);
    }
  });

  byId("transactionForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const type = byId("transactionType").value;
    const amount = Number(byId("transactionAmount").value);
    if (!Number.isFinite(amount) || amount <= 0) return showStatus("Enter an amount greater than zero.", true, byId("transactionForm"));
    const from = byId("fromAccount").value;
    const to = byId("toAccount").value;
    if (type === "transfer" && from === to) return showStatus("Choose two different accounts for a transfer.", true, byId("transactionForm"));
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
    }, byId("transactionForm"));
    if (saved) {
      resetTransactionForm();
      showStatus(wasEditing ? "Transaction updated." : "Transaction saved.", false, byId("transactionForm"));
    }
  });
  byId("cancelEdit").addEventListener("click", resetTransactionForm);

  byId("monthlyBudgetForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const amount = Number(byId("monthlyBudgetInput").value);
    if (!Number.isFinite(amount) || amount <= 0) return showStatus("Enter a limit greater than zero.", true, byId("monthlyBudgetForm"));
    if (updateState((next) => { next.monthlyLimit = amount; }, byId("monthlyBudgetForm"))) {
      showStatus("Monthly limit saved.", false, byId("monthlyBudgetForm"));
    }
  });
  byId("categoryBudgetForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const category = byId("budgetCategory").value;
    const amount = Number(byId("categoryLimit").value);
    if (!state.expenseCategories.some((item) => item.name === category) ||
        !Number.isFinite(amount) || amount <= 0) {
      return showStatus("Choose an expense category and enter a limit greater than zero.", true, byId("categoryBudgetForm"));
    }
    if (updateState((next) => { next.categoryBudgets[category] = amount; }, byId("categoryBudgetForm"))) {
      byId("categoryLimit").value = "";
      byId("categoryBudgetDetails").open = false;
      showStatus("Category limit saved.", false, byId("categoryBudgetDetails"));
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
      return showStatus("Enter valid starting balances.", true, byId("openingBalancesForm"));
    }
    if (updateState((next) => { next.openingBalances = values; }, byId("openingBalancesForm"))) {
      showStatus("Starting balances saved.", false, byId("openingBalancesForm"));
    }
  });
  byId("bankDetailsForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = byId("bankName").value.trim();
    const accountNumber = byId("bankAccountNumber").value.trim();
    if (name.length > 80 || accountNumber.length > 34) {
      return showStatus("Bank name and account number are too long.", true, byId("bankDetailsForm"));
    }
    if (updateState((next) => {
      next.bankDetails = { name, accountNumber };
    }, byId("bankDetailsForm"))) {
      showStatus("Bank details saved.", false, byId("bankDetailsForm"));
    }
  });
  byId("categoryForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const type = byId("newCategoryType").value;
    const name = byId("newCategoryName").value.trim();
    const icon = byId("newCategoryIcon").value.trim() || "*";
    if (!name) return showStatus("Enter a category name.", true, byId("categoryForm"));
    const current = type === "income" ? state.incomeCategories : state.expenseCategories;
    if (current.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      return showStatus("That category already exists.", true, byId("categoryForm"));
    }
    if (updateState((next) => {
      (type === "income" ? next.incomeCategories : next.expenseCategories).push({ name, icon });
    }, byId("categoryForm"))) {
      byId("categoryForm").reset();
      byId("newCategoryIcon").value = "⭐";
      byId("categoryFormDetails").open = false;
      showStatus("Category added.", false, byId("categoryFormDetails"));
    }
  });

  byId("recurringForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const id = byId("recurringId").value;
    const amount = Number(byId("recurringAmount").value);
    const day = Number(byId("recurringDay").value);
    if (!Number.isFinite(amount) || amount <= 0 || !Number.isInteger(day) || day < 1 || day > 28) {
      return showStatus("Enter a positive amount and a day from 1 to 28.", true, byId("recurringForm"));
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
    }, byId("recurringForm"));
    if (saved) {
      resetRecurringForm();
      showStatus(id ? "Recurring rule updated." : "Recurring rule added.", false, byId("recurringFormDetails"));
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
      return showStatus("Enter a goal name, a positive target, and a valid saved amount.", true, byId("goalForm"));
    }
    const goal = { id: id || createId(), title, targetAmount, savedAmount };
    const saved = updateState((next) => {
      if (id) next.goals = next.goals.map((item) => item.id === id ? goal : item);
      else next.goals.push(goal);
    }, byId("goalForm"));
    if (saved) {
      resetGoalForm();
      showStatus(id ? "Savings goal updated." : "Savings goal added.", false, byId("goalFormDetails"));
    }
  });
  byId("cancelGoal").addEventListener("click", resetGoalForm);
  byId("goalList").addEventListener("submit", (event) => {
    const form = event.target.closest("form[data-goal-id]");
    if (!form) return;
    event.preventDefault();
    const amount = Number(form.querySelector('[name="add_saved"]').value);
    const fromAccount = form.querySelector('[name="from_account"]').value;
    const syncAccount = form.querySelector('[name="sync_account"]').checked;
    if (!Number.isFinite(amount) || amount <= 0) {
      showStatus("Enter a savings amount greater than zero.", true, form);
      return;
    }
    const goalId = form.dataset.goalId;
    const saved = updateState((next) => {
      const goal = next.goals.find((item) => item.id === goalId);
      if (!goal) return;
      goal.savedAmount += amount;
      if (syncAccount) {
        next.transactions.push({
          id: createId(), type: "transfer", category: "Transfer", account: fromAccount,
          toAccount: accountWithSource("Savings", fromAccount), amount, date: localDate(),
          note: `Top-up: ${goal.title}`, goalId: goal.id
        });
      }
    }, form);
    if (saved) showStatus("Savings goal updated.", false, form);
  });

  byId("exportCsv").addEventListener("click", exportCsv);
  byId("toggleSummary").addEventListener("click", () => {
    const report = byId("summaryReport");
    const show = report.classList.contains("hidden");
    report.classList.toggle("hidden", !show);
    byId("copySummary").classList.toggle("hidden", !show);
    byId("toggleSummary").textContent = show ? "Hide Summary Report" : "Show Summary Report";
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

  byId("authForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = byId("authEmail").value.trim();
    const password = byId("authPassword").value;
    try {
      const { error } = await cloudClient.auth.signInWithPassword({ email, password });
      if (error) throw error;
    } catch (error) {
      showStatus(`Could not sign in: ${error.message}`, true);
    }
  });
  byId("signUp").addEventListener("click", async () => {
    if (!byId("authForm").reportValidity()) return;
    const email = byId("authEmail").value.trim();
    const password = byId("authPassword").value;
    if (!email || password.length < 8) {
      showStatus("Enter a valid email and a password with at least 8 characters.", true);
      return;
    }
    try {
      const { data, error } = await cloudClient.auth.signUp({
        email,
        password,
        options: { emailRedirectTo: `${location.origin}${location.pathname}` }
      });
      if (error) throw error;
      if (!data.session) showStatus("Account created. Check your email to confirm it, then sign in.");
    } catch (error) {
      showStatus(`Could not create account: ${error.message}`, true);
    }
  });
  byId("resetPassword").addEventListener("click", async () => {
    const email = byId("authEmail").value.trim();
    if (!email) {
      showStatus("Enter your email first, then choose Forgot password.", true);
      return;
    }
    try {
      const { error } = await cloudClient.auth.resetPasswordForEmail(email, {
        redirectTo: `${location.origin}${location.pathname}`
      });
      if (error) throw error;
      showStatus("Password reset email sent. Open its link on this device to set a new password.");
    } catch (error) {
      showStatus(`Could not send the password reset email: ${error.message}`, true);
    }
  });
  byId("passwordUpdateForm").addEventListener("submit", async (event) => {
    event.preventDefault();
    const password = byId("newPassword").value;
    if (password.length < 8) {
      showStatus("Use a password with at least 8 characters.", true);
      return;
    }
    try {
      const { error } = await cloudClient.auth.updateUser({ password });
      if (error) throw error;
      byId("passwordUpdateForm").classList.add("hidden");
      byId("newPassword").value = "";
      showStatus("Password updated.");
    } catch (error) {
      showStatus(`Could not update your password: ${error.message}`, true);
    }
  });
  byId("signOut").addEventListener("click", async () => {
    if ((pendingCloudState || cloudSaveInProgress) &&
        !window.confirm("Some changes may not be synced. Download an unsynced backup before signing out?")) return;
    if (pendingCloudState || cloudSaveInProgress) downloadUnsyncedBackup();
    try {
      const { error } = await cloudClient.auth.signOut();
      if (error) throw error;
    } catch (error) {
      showStatus(`Could not sign out: ${error.message}`, true);
    }
  });
  byId("retrySync").addEventListener("click", retryCloudSave);
  byId("reloadCloud").addEventListener("click", reloadCloudCopy);
  byId("downloadUnsynced").addEventListener("click", downloadUnsyncedBackup);
  byId("importLocalData").addEventListener("click", importDeviceData);
  document.addEventListener("click", (event) => {
    const shortcut = event.target.closest("button[data-scroll]");
    if (!shortcut) {
      const tabShortcut = event.target.closest("button[data-tab-link]");
      if (tabShortcut) setTab(tabShortcut.dataset.tabLink);
      return;
    }
    if (shortcut.dataset.tabLink) setTab(shortcut.dataset.tabLink);
    window.setTimeout(() => {
      const target = byId(shortcut.dataset.scroll);
      if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 0);
  });

  if (!initializeCloud()) applyRecurringRules();
})();
