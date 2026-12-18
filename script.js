"use strict";

(() => {
  const STORAGE_KEY = "trip-split-v1";
  const MAX_EXPENSE_AMOUNT = 10_000_000;
  const MAX_YEN_RATE_UNITS = 1_000_000;
  const MAX_SAFE_INTEGER_DIGITS = String(Number.MAX_SAFE_INTEGER).length;
  const MAX_DESCRIPTION_LENGTH = 100;
  const descriptionSegmenter = new Intl.Segmenter("ru", { granularity: "grapheme" });
  const DESCRIPTION_LIMIT_HINT = "Не длиннее 100 символов";
  const YEN_RATE_INPUT_ERROR = "Курс должен быть больше 0 и не больше 100 ₸";
  const MINIMUM_YEN_EXPENSE_ERROR = "По этому курсу расход меньше 1 ₸.";
  const categories = {
    housing: "Жильё", food: "Еда", transport: "Транспорт",
    entertainment: "Развлечения", other: "Другое"
  };
  const $ = (id) => document.getElementById(id);
  let state = { participants: [], expenses: [] };
  let storedSnapshot = null;
  let storageReadable = true;
  let pendingDeletion = null;
  const paymentDateFormat = new Intl.DateTimeFormat("ru-RU", {
    day: "2-digit", month: "2-digit", year: "numeric"
  });

  function formatMoney(amount, symbol = "₸") {
    return `${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, " ")} ${symbol}`;
  }

  // Читает целую сумму и возвращает подсказку при неверном формате или диапазоне.
  function parseAmount(value) {
    const text = value.trim();
    const normalized = text.replace(/[ \u00a0\u202f]/g, "");
    const amount = Number(normalized);
    if (Number.isNaN(amount) || !/^-?(?:\d+|\d{1,3}(?:[ \u00a0\u202f]\d{3})+)$/.test(text)) {
      return { amount, error: "Введите сумму целым числом, например 5 000" };
    } else if (normalized.replace(/^-/, "").length > MAX_SAFE_INTEGER_DIGITS ||
        amount < 1 || amount > MAX_EXPENSE_AMOUNT) {
      return { amount, error: "Сумма должна быть больше 0 и не больше 10 000 000" };
    }
    return { amount, error: "" };
  }

  function amountInTenge(expense, rate = 0) {
    if (expense.currency !== "JPY") return expense.amount;
    // Курс хранится в десятитысячных долях тенге. Прибавление половины округляет 0,5 вверх.
    return Number((BigInt(expense.amount) * BigInt(rate) + 5000n) / 10000n);
  }

  function summarizeExpenses(expenses, rate) {
    let total = 0;
    const entries = [];
    for (const expense of expenses) {
      const tenge = amountInTenge(expense, rate);
      total += tenge;
      if (tenge < 1 || !Number.isSafeInteger(total)) return null;
      entries.push({ expense, tenge });
    }
    return { total, entries };
  }

  function formatRate(rate) {
    const digits = String(rate).padStart(5, "0");
    const fraction = digits.slice(-4).replace(/0+$/, "");
    return fraction ? `${digits.slice(0, -4)},${fraction}` : digits.slice(0, -4);
  }

  function calculateBalance(participants, { entries }) {
    const everyone = participants.map((_, index) => index);
    const paid = participants.map(() => 0);
    const shares = participants.map(() => 0);
    const groups = new Map();
    for (const { expense, tenge } of entries) {
      paid[expense.payer] += tenge;
      const members = expense.splitBetween ?? everyone;
      const key = members.join(",");
      const group = groups.get(key) ?? { members, total: 0 };
      group.total += tenge;
      groups.set(key, group);
    }

    let hasRemainder = false;
    for (const { members, total } of groups.values()) {
      const remainder = total % members.length;
      const baseShare = (total - remainder) / members.length;
      hasRemainder ||= remainder > 0;
      members.forEach((id, position) => {
        shares[id] += baseShare + (position < remainder ? 1 : 0);
      });
    }
    return {
      hasRemainder,
      rows: participants.map((name, index) => ({
        name, paid: paid[index], share: shares[index], difference: paid[index] - shares[index]
      }))
    };
  }

  function minimumTransfers(differences) {
    const remaining = [...differences];
    let best = null;
    const path = [];

    // Перебираем пары, каждый перевод закрывает хотя бы один остаток.
    // Минимальный план можно представить лесом: удаляя его крайние
    // вершины, получаем именно такие переводы. Перебор находит минимум,
    // в отличие от выбора только самого крупного долга. Участников не более 6.
    function search() {
      if (remaining.every((amount) => amount === 0n)) {
        if (best === null || path.length < best.length) best = [...path];
        return;
      }
      if (best !== null && path.length >= best.length) return;
      for (let from = 0; from < remaining.length; from += 1) {
        if (remaining[from] >= 0) continue;
        for (let to = 0; to < remaining.length; to += 1) {
          if (remaining[to] <= 0) continue;
          const debt = remaining[from];
          const credit = remaining[to];
          const amount = -debt < credit ? -debt : credit;
          remaining[from] = debt + amount;
          remaining[to] = credit - amount;
          path.push({ from, to, amount });
          search();
          path.pop();
          remaining[from] = debt;
          remaining[to] = credit;
        }
      }
    }
    search();
    return best;
  }

  function renderBalance(summary) {
    const { rows, hasRemainder } = calculateBalance(state.participants, summary);
    const fragment = document.createDocumentFragment();
    rows.forEach((row) => {
      const item = document.createElement("li");
      item.className = "min-w-0 rounded-xl border border-solid border-outline bg-surface p-4 wrap-anywhere";
      const name = document.createElement("h3");
      name.className = "m-0 mb-2 text-title-medium font-semibold";
      name.textContent = row.name;
      const details = document.createElement("dl");
      details.className = "m-0 grid grid-cols-1 gap-2 md:grid-cols-2";
      const status = row.difference > 0 ? "Ему должны" : row.difference < 0 ? "Должен" : "Расчёт закрыт";
      [["Заплатил", formatMoney(row.paid)], ["Доля", formatMoney(row.share)],
        ["Разница", `${status}: ${formatMoney(Math.abs(row.difference))}`]].forEach(([label, value]) => {
        const field = document.createElement("div");
        field.className = "min-w-0 last:col-span-full";
        const term = document.createElement("dt");
        term.className = "text-label-large text-on-surface-variant";
        term.textContent = label;
        const amount = document.createElement("dd");
        amount.className = "m-0 font-semibold tabular-nums";
        amount.textContent = value;
        field.append(term, amount);
        details.append(field);
      });
      item.append(name, details);
      fragment.append(item);
    });
    $("balance-list").replaceChildren(fragment);
    $("rounding-note").hidden = !hasRemainder;

    renderTransfers(rows.map((row) => row.difference));
  }

  function renderTransfers(differences, focusIndex) {
    const payments = state.payments ?? [];
    // После пересчёта остаток с учётом прежних платежей может превышать безопасный диапазон Number.
    const remaining = differences.map((difference) => BigInt(difference));
    for (const { from, to, amount } of payments) {
      remaining[from] += BigInt(amount);
      remaining[to] -= BigInt(amount);
    }
    const transfers = minimumTransfers(remaining);
    const items = [...payments, ...transfers].map((transfer, index) =>
      createTransferItem(transfer, differences, index));
    $("transfers-list").replaceChildren(...items);
    const status = $("transfers-empty");
    status.hidden = transfers.length > 0;
    const message = state.expenses.length || payments.length ? "Все рассчитались" : "Расходов пока нет";
    if (status.textContent !== message) status.textContent = message;
    if (focusIndex !== undefined) {
      items[Math.min(focusIndex, items.length - 1)]?.querySelector("button").focus();
    }
  }

  function createTransferItem(transfer, differences, index) {
    const { from, to, amount, paidOn } = transfer;
    const isPaid = paidOn !== undefined;
    const item = document.createElement("li");
    item.className = "flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-solid border-outline bg-surface p-4 font-semibold wrap-anywhere tabular-nums";
    const details = document.createElement("div");
    details.className = "min-w-0 flex-[1_1_15rem]";
    const description = document.createElement("span");
    description.textContent = `${state.participants[from]} → ${state.participants[to]}: ${formatMoney(amount)}`;
    const date = document.createElement("span");
    date.className = "block text-label-large font-normal text-on-surface-variant";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "secondary min-w-11 max-w-full";

    description.classList.toggle("line-through", isPaid);
    date.hidden = !isPaid;
    date.textContent = isPaid ? `Оплачено ${paymentDateFormat.format(paidOn)}` : "";
    button.textContent = isPaid ? "Отменить отметку" : "Оплачено";
    button.setAttribute("aria-label", `${button.textContent}: ${description.textContent}`);

    button.addEventListener("click", withLatestState(() => {
      if (!button.isConnected) {
        $("save-status").textContent = "Данные обновились. Проверьте список переводов.";
        return;
      }
      const previousPayments = state.payments ?? [];
      const payments = isPaid
        ? previousPayments.filter((entry) => entry !== transfer)
        : [...previousPayments, {
          from, to, amount: amount <= Number.MAX_SAFE_INTEGER ? Number(amount) : String(amount), paidOn: Date.now()
        }];
      if (!persist({ ...state, payments }, "Отметка об оплате не изменена.")) return;
      renderTransfers(differences, isPaid ? index : payments.length - 1);
    }));
    details.append(description, date);
    item.append(details, button);
    return item;
  }

  function validPaymentAmount(amount) {
    return (Number.isSafeInteger(amount) && amount > 0) ||
      (typeof amount === "string" && /^[1-9]\d*$/.test(amount));
  }

  function validStoredState(value) {
    if (!value || !Array.isArray(value.participants) || !Array.isArray(value.expenses)) return false;
    if (Object.hasOwn(value, "yenRateUnits") &&
        (!Number.isSafeInteger(value.yenRateUnits) || value.yenRateUnits <= 0)) return false;
    const names = value.participants;
    if (names.length < 3 || names.length > 6) return false;
    if (!names.every((name) => typeof name === "string" && name.trim() && name === name.trim())) return false;
    if (new Set(names.map((name) => name.toLocaleLowerCase("ru"))).size !== names.length) return false;
    if (Object.hasOwn(value, "payments") &&
        (!Array.isArray(value.payments) || !value.payments.every((payment) =>
          payment && Number.isInteger(payment.from) && names[payment.from] &&
          Number.isInteger(payment.to) && names[payment.to] && payment.from !== payment.to &&
          validPaymentAmount(payment.amount) &&
          Number.isSafeInteger(payment.paidOn) && !Number.isNaN(new Date(payment.paidOn).getTime())))) return false;
    return value.expenses.every((expense) => {
      if (!expense || !Number.isInteger(expense.payer) || !names[expense.payer]) return false;
      if (!Number.isSafeInteger(expense.amount) || expense.amount <= 0) return false;
      if (typeof expense.description !== "string" || !expense.description.trim()) return false;
      if (Object.hasOwn(expense, "currency") && expense.currency !== "KZT" && expense.currency !== "JPY") return false;
      if (Object.hasOwn(expense, "splitBetween")) {
        const members = expense.splitBetween;
        if (!Array.isArray(members) || members.length === 0 ||
            !members.every((id, index) => Number.isInteger(id) && names[id] &&
              (index === 0 || id > members[index - 1]))) return false;
      }
      return Object.hasOwn(categories, expense.category);
    }) && summarizeExpenses(value.expenses, value.yenRateUnits) !== null;
  }

  function storageMessage(message) {
    $("storage-error").textContent = message;
    $("storage-error").hidden = false;
  }

  function refreshStoredState() {
    if (!storageReadable) return false;
    try {
      const stored = localStorage.getItem(STORAGE_KEY);
      if (stored === storedSnapshot) return true;
      const parsed = JSON.parse(stored);
      if (!validStoredState(parsed)) throw new Error("Invalid saved data");
      const hadParticipants = state.participants.length > 0;
      state = parsed;
      storedSnapshot = stored;
      if (hadParticipants) {
        if (!$("rate-status").classList.contains("is-unsaved")) {
          $("yen-rate").value = state.yenRateUnits === undefined ? "" : formatRate(state.yenRateUnits);
        }
        renderExpenses();
      } else {
        renderTrip();
      }
      return true;
    } catch {
      storageReadable = false;
      storageMessage("Не удалось прочитать сохранённые данные. Проверьте доступ к хранилищу браузера и обновите страницу. Сохранение остановлено, чтобы не потерять прежние записи.");
      return false;
    }
  }

  function withLatestState(change) {
    return (event) => {
      event.preventDefault();
      const update = () => {
        if (refreshStoredState()) change();
      };
      // Блокировка объединяет чтение и запись для вкладок одного браузера.
      if (navigator.locks) {
        navigator.locks.request(STORAGE_KEY, update).catch(() => {
          storageMessage("Не удалось начать сохранение. Обновите страницу и попробуйте ещё раз.");
        });
      } else {
        update();
      }
    };
  }

  function persist(nextState, failureMessage = "Запись не добавлена.") {
    if (!storageReadable) return false;
    try {
      const stored = JSON.stringify(nextState);
      localStorage.setItem(STORAGE_KEY, stored);
      storedSnapshot = stored;
      state = nextState;
      $("storage-error").hidden = true;
      return true;
    } catch {
      storageMessage(`Не удалось сохранить данные. Проверьте, разрешено ли браузеру хранить данные, и попробуйте ещё раз. ${failureMessage}`);
      return false;
    }
  }

  function addNameField() {
    const index = $("name-fields").children.length;
    if (index >= 6) return;
    const row = document.createElement("div");
    row.className = "name-row";
    const field = document.createElement("div");
    field.className = "field";
    const label = document.createElement("label");
    label.htmlFor = `name-${index}`;
    label.textContent = `Участник ${index + 1}`;
    const input = document.createElement("input");
    input.id = label.htmlFor;
    input.type = "text";
    input.maxLength = 60;
    input.required = true;
    input.autocomplete = "off";
    input.setAttribute("aria-describedby", "participants-error");
    field.append(label, input);
    row.append(field);
    // Дополнительное поле можно убрать до сохранения состава.
    if (index >= 3) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "secondary";
      remove.textContent = "Убрать";
      remove.setAttribute("aria-label", `Убрать участника ${index + 1}`);
      remove.addEventListener("click", () => {
        row.remove();
        Array.from($("name-fields").children).forEach((item, position) => {
          const nameInput = item.querySelector("input");
          nameInput.id = `name-${position}`;
          item.querySelector("label").htmlFor = nameInput.id;
          item.querySelector("label").textContent = `Участник ${position + 1}`;
          item.querySelector("button")?.setAttribute("aria-label", `Убрать участника ${position + 1}`);
        });
        $("add-person").disabled = false;
        $("add-person").focus();
      });
      row.append(remove);
    }
    $("name-fields").append(row);
    $("add-person").disabled = index + 1 >= 6;
    return input;
  }

  function renderTrip() {
    $("setup").hidden = true;
    $("trip").hidden = false;
    $("yen-rate").value = state.yenRateUnits === undefined ? "" : formatRate(state.yenRateUnits);
    $("participants-list").replaceChildren();
    state.participants.forEach((name, index) => {
      const chip = document.createElement("li");
      chip.textContent = name;
      $("participants-list").append(chip);
      const option = document.createElement("option");
      option.value = String(index);
      option.textContent = name;
      $("payer").append(option);
      const splitOption = $("split-option-template").content.cloneNode(true);
      splitOption.querySelector("input").value = String(index);
      splitOption.querySelector("span").textContent = name;
      $("split-options").append(splitOption);
    });
    renderExpenses();
  }

  function renderExpenses() {
    const summary = summarizeExpenses(state.expenses, state.yenRateUnits);
    $("total").textContent = formatMoney(summary.total);
    $("empty-state").hidden = state.expenses.length > 0;
    const fragment = document.createDocumentFragment();
    summary.entries.forEach(({ expense, tenge }) => {
      const item = document.createElement("li");
      item.className = "expense";
      const top = document.createElement("div");
      top.className = "flex flex-col gap-2 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4";
      const title = document.createElement("h3");
      title.textContent = expense.description;
      const amount = document.createElement("span");
      amount.className = "max-w-full font-bold wrap-anywhere tabular-nums sm:max-w-1/2 sm:shrink-0 sm:text-right";
      const amountText = expense.currency === "JPY"
        ? `${formatMoney(expense.amount, "¥")} = ${formatMoney(tenge)}`
        : formatMoney(tenge);
      amount.textContent = amountText;
      top.append(title, amount);
      const meta = document.createElement("p");
      meta.className = "expense-meta";
      const payer = document.createElement("span");
      payer.textContent = `Плательщик: ${state.participants[expense.payer]}`;
      const category = document.createElement("span");
      category.className = "category-tag";
      category.textContent = categories[expense.category];
      meta.append(payer, category);
      const splitMeta = document.createElement("p");
      splitMeta.className = "expense-meta";
      const splitNames = document.createElement("span");
      const names = expense.splitBetween?.map((id) => state.participants[id]) ?? state.participants;
      splitNames.textContent = `На кого разделён: ${names.join(", ")}`;
      splitMeta.append(splitNames);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "secondary delete-expense";
      remove.textContent = "Удалить";
      remove.setAttribute("aria-label", `Удалить расход «${expense.description}» на ${amountText}`);
      remove.addEventListener("click", () => {
        pendingDeletion = { expense, button: remove };
        $("delete-description").textContent = `Удалить расход «${expense.description}» на ${amountText}?`;
        $("delete-dialog").showModal();
      });
      item.append(top, meta, splitMeta, remove);
      fragment.append(item);
    });
    $("expenses-list").replaceChildren(fragment);
    renderBalance(summary);
  }

  $("cancel-delete").addEventListener("click", () => $("delete-dialog").close());
  $("delete-dialog").addEventListener("close", () => {
    // При отмене возвращаем фокус к исходной кнопке, после удаления — к списку.
    const button = pendingDeletion?.button;
    pendingDeletion = null;
    if (button?.isConnected) button.focus();
    else $("history-title").focus();
  });
  $("confirm-delete").addEventListener("click", withLatestState(() => {
    if (!pendingDeletion) return;
    const index = state.expenses.indexOf(pendingDeletion.expense);
    if (index === -1) {
      $("save-status").textContent = "Данные обновились. Проверьте список расходов.";
      $("delete-dialog").close();
      return;
    }
    const expenses = state.expenses.filter((_, position) => position !== index);
    $("save-status").textContent = "";
    if (persist({ ...state, expenses }, "Расход не удалён.")) {
      renderExpenses();
      $("save-status").textContent = "Расход удалён.";
    }
    $("delete-dialog").close();
  }));

  $("add-person").addEventListener("click", () => addNameField()?.focus());

  $("participants-form").addEventListener("submit", withLatestState(() => {
    if (state.participants.length) return;
    const fields = Array.from($("name-fields").querySelectorAll("input"));
    const names = fields.map((input) => input.value.trim());
    const seen = new Set();
    let firstInvalid;
    fields.forEach((input, index) => {
      const name = names[index].toLocaleLowerCase("ru");
      const invalid = !name || seen.has(name);
      input.setAttribute("aria-invalid", String(invalid));
      if (invalid && !firstInvalid) firstInvalid = input;
      seen.add(name);
    });
    const invalidCount = names.length < 3 || names.length > 6;
    $("participants-error").textContent = invalidCount ? "Нужно от 3 до 6 участников." :
      firstInvalid ? "Введите непустые и разные имена участников." : "";
    if (firstInvalid || invalidCount) {
      firstInvalid?.focus();
      return;
    }
    if (persist({ participants: names, expenses: [] })) {
      renderTrip();
      $("payer").focus();
    }
  }));

  // Читает курс в десятитысячных долях тенге и проверяет формат и диапазон.
  function parseYenRate(value) {
    const normalized = value.trim().replace(/^([.,])/, "0$1");
    const match = /^(\d+)(?:[.,](\d{1,4}))?$/.exec(normalized);
    const digits = match ? match[1] + (match[2] ?? "").padEnd(4, "0") : "";
    if (digits.length > MAX_SAFE_INTEGER_DIGITS) return null;
    const rate = Number(digits);
    if (Number.isNaN(rate) || rate < 1 || rate > MAX_YEN_RATE_UNITS) return null;
    return rate;
  }

  const rateStatus = $("rate-status");
  const rateError = $("rate-error");
  // Отмечает несохранённый курс и снимает подсказку после исправления формата или диапазона.
  $("yen-rate").addEventListener("input", (event) => {
    rateStatus.textContent = "Курс не сохранён — нажмите «Сохранить курс»";
    rateStatus.classList.add("is-unsaved");
    const input = event.currentTarget;
    if (rateError.textContent === YEN_RATE_INPUT_ERROR && parseYenRate(input.value) !== null) {
      rateError.textContent = "";
      input.removeAttribute("aria-invalid");
    }
  });

  // Проверяет курс и сохраняет его, если расходы по нему можно пересчитать.
  $("rate-form").addEventListener("submit", withLatestState(() => {
    if (!state.participants.length) return;
    const input = $("yen-rate");
    const rate = parseYenRate(input.value);
    let error = "";
    if (rate === null) {
      error = YEN_RATE_INPUT_ERROR;
    } else if (summarizeExpenses(state.expenses, rate) === null) {
      error = "При таком курсе отдельный расход меньше 1 ₸ или итог слишком велик.";
    }
    if (!rateStatus.classList.contains("is-unsaved")) rateStatus.textContent = "";
    rateError.textContent = error;
    input.setAttribute("aria-invalid", String(Boolean(error)));
    if (error) {
      input.focus();
      return;
    }
    if (!persist({ ...state, yenRateUnits: rate }, "Курс не сохранён.")) {
      rateError.textContent = "Не удалось сохранить курс. Попробуйте ещё раз.";
      input.setAttribute("aria-invalid", "true");
      input.focus();
      return;
    }
    input.value = formatRate(rate);
    if ($("currency").value === "JPY") {
      clearCurrencyError();
      const amountError = $("amount-error");
      const { amount, error: amountInputError } = parseAmount($("amount").value);
      if (amountError.textContent === MINIMUM_YEN_EXPENSE_ERROR &&
          !amountInputError && amountInTenge({ amount, currency: "JPY" }, rate) >= 1) {
        amountError.textContent = "";
        $("amount").removeAttribute("aria-invalid");
      }
    }
    renderExpenses();
    rateStatus.classList.remove("is-unsaved");
    rateStatus.textContent = "Курс сохранён.";
  }));

  function updateAmountLabel() {
    $("amount-label").textContent = $("currency").value === "JPY" ? "Сумма, ¥" : "Сумма, ₸";
  }

  // Возвращает подсказку для неподдерживаемой валюты или иен без сохранённого курса.
  function getCurrencyError(currency) {
    if (currency !== "KZT" && currency !== "JPY") return "Выберите валюту.";
    if (currency === "JPY" && state.yenRateUnits === undefined) return "Сначала сохраните курс иены";
    return "";
  }

  // Снимает подсказку и отметку ошибки у валюты.
  function clearCurrencyError() {
    $("currency-error").textContent = "";
    $("currency").removeAttribute("aria-invalid");
  }

  // Обновляет подпись суммы и уже показанные ошибки валюты и суммы.
  $("currency").addEventListener("change", (event) => {
    updateAmountLabel();
    const error = getCurrencyError(event.currentTarget.value);
    if (!error) {
      clearCurrencyError();
    } else if ($("currency-error").textContent) {
      $("currency-error").textContent = error;
    }
    updateAmountError();
  });
  window.addEventListener("pageshow", updateAmountLabel);

  // Проверяет, что выбран плательщик из списка участников.
  function isValidPayer(value) {
    return state.participants.some((_, index) => String(index) === value);
  }

  // Проверяет, что выбрана одна из категорий расходов.
  function isValidCategory(value) {
    return Object.hasOwn(categories, value);
  }

  // Снимает ошибку поля после выбора участника из списка.
  $("payer").addEventListener("change", (event) => {
    if (isValidPayer(event.currentTarget.value)) {
      $("payer-error").textContent = "";
      event.currentTarget.removeAttribute("aria-invalid");
    }
  });

  // Снимает ошибку поля после выбора категории из списка.
  $("category").addEventListener("change", (event) => {
    if (isValidCategory(event.currentTarget.value)) {
      $("category-error").textContent = "";
      event.currentTarget.removeAttribute("aria-invalid");
    }
  });

  $("split-people").addEventListener("change", (event) => {
    if (event.target.checked) {
      $("split-people-error").textContent = "";
      $("split-people").removeAttribute("aria-invalid");
    }
  });

  // Проверяет, можно ли пересчитать расход в тенге и прибавить его к итогу.
  function expenseConversionError(expense) {
    if (amountInTenge(expense, state.yenRateUnits) < 1) {
      return MINIMUM_YEN_EXPENSE_ERROR;
    } else if (summarizeExpenses([expense, ...state.expenses], state.yenRateUnits) === null) {
      return "Сумма слишком велика для точного подсчёта итога.";
    }
    return "";
  }

  // Обновляет показанную ошибку суммы при изменении суммы или валюты.
  function updateAmountError() {
    const errorMessage = $("amount-error");
    if (!errorMessage.textContent) return;
    const input = $("amount");
    const { amount, error } = parseAmount(input.value);
    const currency = $("currency").value;
    const canConvert = currency === "KZT" || (currency === "JPY" && state.yenRateUnits !== undefined);
    const message = error || (canConvert ? expenseConversionError({ amount, currency }) : "");
    errorMessage.textContent = message;
    input.setAttribute("aria-invalid", String(Boolean(message)));
  }

  $("amount").addEventListener("input", updateAmountError);

  // Считает видимые символы описания до первого превышения лимита.
  function countDescriptionCharacters(description) {
    let length = 0;
    for (const _ of descriptionSegmenter.segment(description)) {
      length += 1;
      if (length > MAX_DESCRIPTION_LENGTH) break;
    }
    return length;
  }

  // Показывает лимит описания во время ввода и снимает исправленную ошибку.
  $("description").addEventListener("input", (event) => {
    const input = event.currentTarget;
    const length = countDescriptionCharacters(input.value.trim());
    const errorMessage = $("description-error");
    if (length >= MAX_DESCRIPTION_LENGTH) {
      errorMessage.textContent = DESCRIPTION_LIMIT_HINT;
      input.setAttribute("aria-invalid", String(length > MAX_DESCRIPTION_LENGTH));
    } else if (length > 0 || errorMessage.textContent === DESCRIPTION_LIMIT_HINT) {
      errorMessage.textContent = "";
      input.removeAttribute("aria-invalid");
    }
  });

  $("expense-form").addEventListener("submit", withLatestState(() => {
    if (!state.participants.length) return;
    $("save-status").textContent = "";
    const { amount, error: amountError } = parseAmount($("amount").value);
    const payer = $("payer").value;
    const category = $("category").value;
    const description = $("description").value.trim();
    const descriptionLength = countDescriptionCharacters(description);
    const currency = $("currency").value;
    const splitOptions = Array.from($("split-options").querySelectorAll("input"));
    const splitBetween = splitOptions.filter((input) => input.checked).map((input) => Number(input.value));
    const expense = { payer: Number(payer), amount, description, category, currency, splitBetween };
    const errors = {
      payer: isValidPayer(payer) ? "" : "Выберите участника.",
      category: isValidCategory(category) ? "" : "Выберите категорию.",
      currency: getCurrencyError(currency),
      amount: amountError,
      description: !description ? "Напишите, за что заплатили." :
        descriptionLength > MAX_DESCRIPTION_LENGTH ? DESCRIPTION_LIMIT_HINT : "",
      "split-people": splitBetween.length === 0 ? "Выберите хотя бы одного участника" : "",
    };
    if (!errors.currency && !errors.amount) {
      errors.amount = expenseConversionError(expense);
    }
    let firstInvalid;
    Object.entries(errors).forEach(([id, message]) => {
      $(`${id}-error`).textContent = id === "description" && descriptionLength === MAX_DESCRIPTION_LENGTH
        ? DESCRIPTION_LIMIT_HINT : message;
      $(id).setAttribute("aria-invalid", String(Boolean(message)));
      if (message && !firstInvalid) firstInvalid = id === "split-people" ? splitOptions[0] : $(id);
    });
    if (firstInvalid) {
      firstInvalid.focus();
      return;
    }
    if (persist({ ...state, expenses: [expense, ...state.expenses] })) {
      renderExpenses();
      $("amount").value = "";
      $("description").value = "";
      $("description-error").textContent = "";
      splitOptions.forEach((input) => { input.checked = true; });
      $("save-status").textContent = "Расход сохранён.";
      $("amount").focus();
    }
  }));

  for (let i = 0; i < 3; i += 1) addNameField();
  refreshStoredState();
})();
