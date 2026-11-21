"use strict";

const uploadForm = document.querySelector("#upload");
if (uploadForm) {
  uploadForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const file = uploadForm.elements.original.files[0];
    if (!file) return;
    const status = document.querySelector("#upload-status");
    const button = uploadForm.querySelector("button");
    button.disabled = true;
    status.textContent = "Saving and reading the document…";
    try {
      const response = await fetch("/upload", {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Books-Token": uploadForm.elements.token.value,
          "X-Original-Label": encodeURIComponent(file.name),
        },
        body: file,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      window.location.assign(result.location);
    } catch (error) {
      status.textContent = error.message || "Import failed.";
      button.disabled = false;
    }
  });
}
