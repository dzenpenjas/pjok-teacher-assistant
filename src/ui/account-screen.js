function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(label, primary = false) {
  const node = element("button", primary ? "primary-action compact-action" : "btn-tool compact-action", label);
  node.type = "button";
  return node;
}

export function renderAccountScreen(state, actions) {
  const main = element("main", "screen account-screen");
  const card = element("section", "settings-card account-card");
  const logo = element("img", "account-logo");
  logo.src = "./icons/icon.svg";
  logo.alt = "";
  card.append(logo, element("h1", "screen-title", "GuruPJOK"));
  main.append(card);

  const status = element("p", "screen-copy", state.message ?? "");
  status.setAttribute("role", "status");
  card.append(status);

  if (state.status === "unconfigured") return main;

  if (state.status === "initializing" || state.status === "account-switching" || state.status === "authenticating") {
    status.textContent = state.status === "authenticating" ? "Memeriksa akun…" : "Menyiapkan akun…";
    return main;
  }

  if (state.status === "claim" || state.status === "workspace-error") {
    if (state.email) card.append(element("p", "screen-copy", state.email));
    if (state.status === "workspace-error") {
      const retry = button("Coba lagi", true);
      retry.addEventListener("click", actions.retryWorkspace);
      card.append(retry);
    } else {
      card.append(
        element("h2", "section-title", "Data lokal sebelum masuk"),
        element("p", "screen-copy", "Pilih apakah data lokal di perangkat ini akan dihubungkan ke akun Anda.")
      );
      const list = element("ul");
      const names = {
        schools: "Sekolah", teachers: "Guru", academicYears: "Tahun ajaran", semesters: "Semester",
        classes: "Kelas", students: "Siswa", studentNotes: "Catatan siswa", studentTags: "Tag siswa",
        sessions: "Sesi pembelajaran", schedules: "Jadwal", attendanceRecords: "Presensi",
        sessionActivities: "Aktivitas sesi", assessmentDefinitions: "Instrumen asesmen",
        assessmentSessions: "Sesi asesmen", assessmentResults: "Nilai", growthRecords: "Pertumbuhan",
        studentObservations: "Observasi", studentReports: "Laporan"
      };
      for (const [name, count] of Object.entries(state.offer.counts)) {
        if (count) list.append(element("li", "", `${names[name]} · ${count}`));
      }
      const claim = button("Hubungkan data lokal ke akun ini", true);
      const skip = button("Lanjut tanpa impor");
      const decide = (choice) => {
        claim.disabled = true;
        skip.disabled = true;
        void actions.decideClaim(choice);
      };
      claim.addEventListener("click", () => decide(true));
      skip.addEventListener("click", () => decide(false));
      card.append(list, claim, skip);
    }
    const logout = button("Keluar");
    logout.addEventListener("click", actions.logout);
    card.append(logout);
    return main;
  }

  card.append(element("h2", "section-title", state.status === "password-recovery" ? "Buat kata sandi baru" : "Masuk ke akun"));
  const form = element("form", "master-form account-form");
  const emailField = element("label", "field");
  const email = element("input");
  email.type = "email";
  email.autocomplete = "username";
  email.required = state.status !== "password-recovery";
  emailField.append(element("span", "", "Email"), email);

  const passwordField = element("label", "field");
  const password = element("input");
  password.type = "password";
  password.required = true;
  password.autocomplete = state.status === "password-recovery" ? "new-password" : "current-password";
  passwordField.append(element("span", "", state.status === "password-recovery" ? "Kata sandi baru" : "Kata sandi"), password);
  const show = button("Tampilkan kata sandi");
  show.setAttribute("aria-pressed", "false");
  show.addEventListener("click", () => {
    const reveal = password.type === "password";
    password.type = reveal ? "text" : "password";
    show.textContent = reveal ? "Sembunyikan kata sandi" : "Tampilkan kata sandi";
    show.setAttribute("aria-pressed", String(reveal));
  });

  const submit = button(state.status === "password-recovery" ? "Simpan kata sandi" : "Masuk", true);
  submit.type = "submit";
  if (state.status !== "password-recovery") form.append(emailField);
  form.append(passwordField, show, submit);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      if (state.status === "password-recovery") await actions.updatePassword(password.value);
      else await actions.login(email.value.trim(), password.value);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      password.value = "";
      submit.disabled = false;
    }
  });
  if (state.status !== "password-recovery") {
    const reset = button("Lupa kata sandi");
    reset.addEventListener("click", async () => {
      if (!email.reportValidity()) return;
      reset.disabled = true;
      try {
        await actions.sendPasswordReset(email.value.trim());
        status.textContent = "Jika email terdaftar, petunjuk pemulihan akan dikirim.";
      } catch (error) {
        status.textContent = error.message;
      } finally {
        reset.disabled = false;
      }
    });
    form.append(reset);
  } else {
    const cancel = button("Batalkan pemulihan");
    cancel.addEventListener("click", actions.logout);
    form.append(cancel);
  }
  card.append(form);
  return main;
}
