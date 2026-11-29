# EasyResearch Desktop

EasyResearch Desktop runs the same EasyResearch backend and Web interface as the npm CLI. It embeds the matching native EasyResearch executable, so Node and Bun are not required at runtime.

## 0.1.27 highlights

- Open **Session outputs** to find files the Research Assistant explicitly delivered on the current conversation branch. Each file is checked again before opening in the preview.
- See what is running and which step failed, even when tasks overlap. You can reopen a failed command’s output and exit status. Accepted research stages link to both the plan and the evidence.
- Start a new conversation with a **Literature review**, **Paper reproduction**, **Automatic experiments**, or **Full research project** template. Each fills in an editable draft and waits for you to send it.

## 0.1.27 更新

- 打开**本次成果**，即可找到研究助手在当前会话分支明确交付的文件，点击时会再次核验文件并打开预览。
- **当前任务**同时展示正在执行的步骤和失败步骤。命令失败后仍可查看输出和退出状态；已验收的科研阶段可追溯到计划与证据。
- 新会话提供**文献综述、论文复现、自动实验、完整科研项目**四个模板。选择后只填入可编辑草稿，由你决定何时发送。

## Downloads

- Windows x64: download the `.exe` installer and choose a folder in the installation wizard.
- macOS Apple silicon: download the `macos-arm64.dmg`, open it, and drag EasyResearch to Applications.
- Linux ARM64 (aarch64) with glibc: download `EasyResearch-<version>-linux-arm64.AppImage` or `EasyResearch-<version>-linux-arm64.deb` (Debian/Ubuntu), available starting with 0.1.12.
- Linux x64: use the npm CLI; its desktop build remains a development preview.

For Linux ARM64, replace the version below with the downloaded release:

```bash
version=0.1.27
chmod +x "EasyResearch-${version}-linux-arm64.AppImage"
"./EasyResearch-${version}-linux-arm64.AppImage"
```

Or install the Debian/Ubuntu package and open EasyResearch from the applications menu:

```bash
version=0.1.27
sudo apt install "./EasyResearch-${version}-linux-arm64.deb"
```

If the AppImage cannot start because the host restricts unprivileged user namespaces, use the `.deb` package or restore the host's namespace support. The app requires a working sandbox.

The npm CLI also supports Linux ARM64: `npm install -g easyresearch@latest --registry=https://registry.npmjs.org/` selects the native package automatically.

The Windows installer is unsigned. The macOS app has ad-hoc integrity signatures but is not Developer ID-signed or notarized. Windows SmartScreen and macOS Gatekeeper may display a warning. On macOS, after verifying the checksum and attestation, remove quarantine with:

```bash
xattr -dr com.apple.quarantine /Applications/EasyResearch.app
```

## Verification

`SHA256SUMS` contains the checksum of each installer. Verify the downloaded file before installation:

```powershell
Get-FileHash -Algorithm SHA256 .\EasyResearch-*.exe
```

```bash
shasum -a 256 EasyResearch-*.dmg
```

```bash
sha256sum EasyResearch-*-linux-arm64.AppImage  # or the downloaded .deb
```

GitHub build-provenance attestations are also published. With the GitHub CLI installed:

```bash
gh attestation verify <downloaded-file> --repo hdu-ailab/EasyResearch
```

Click the version button for update controls. Installation/restart stops active work after confirmation. If Desktop installation is unavailable or fails, open the latest Release; a verified manual download can also be revealed in the file manager. Existing `~/.easyresearch/agent` state is preserved.

Clients on 0.1.23 or earlier need one manual upgrade to gain these controls. For npm, upgrade the package and launch `easyresearch` again.
