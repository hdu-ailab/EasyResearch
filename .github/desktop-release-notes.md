# EasyResearch Desktop

EasyResearch Desktop runs the same EasyResearch backend and Web interface as the npm CLI. It embeds the matching native EasyResearch executable, so Node and Bun are not required at runtime.

## 0.1.31 highlights

- **Recover unsent messages.** When a message is rejected, the composer restores your draft and its file and Skill references. If you have started another message, you can recover the earlier draft separately.
- **More reliable sessions.** First commands work in new projects. Renaming a session no longer needs a connected model or moves a running command to the background. A subagent changing roles no longer blocks history deletion.
- **Accurate activity and usage.** Tool results stay with the right call across turns and reloads. Statistics include cache warming and extension usage. Models that require reasoning show a supported level.
- **Background tasks and settings.** SSH reports an error if completion cannot be confirmed. Restart recovery, multi-tab connections and long timeouts are more reliable. Adding an agent no longer overwrites an existing definition.

## 0.1.31 更新

- **恢复未发送的消息。** 消息被拒收后，输入框会恢复草稿及文件、技能引用。如果已经开始写下一条消息，可以单独恢复之前的草稿。
- **会话操作更可靠。** 修复新项目首次执行扩展命令失败的问题。会话改名无需连接模型，也不会把运行中的命令转入后台。子智能体切换角色后，仍可正常删除历史记录。
- **工具结果和用量更准确。** 跨轮调用和刷新后，工具输出与对应命令保持一致。统计纳入缓存预热和扩展用量，必须开启推理的模型会显示支持的思考强度。
- **后台任务与设置。** SSH 无法确认命令是否完成时会报告错误。改进重启恢复、多标签页连接和长超时处理，防止添加智能体时覆盖已有定义。

## Downloads

- Windows x64: download the `.exe` installer and choose a folder in the installation wizard.
- macOS Apple silicon: download the `macos-arm64.dmg`, open it, and drag EasyResearch to Applications.
- Linux ARM64 (aarch64) with glibc: download `EasyResearch-<version>-linux-arm64.AppImage` or `EasyResearch-<version>-linux-arm64.deb` (Debian/Ubuntu), available starting with 0.1.12.
- Linux x64: use the npm CLI; its desktop build remains a development preview.

For Linux ARM64, replace the version below with the downloaded release:

```bash
version=0.1.31
chmod +x "EasyResearch-${version}-linux-arm64.AppImage"
"./EasyResearch-${version}-linux-arm64.AppImage"
```

Or install the Debian/Ubuntu package and open EasyResearch from the applications menu:

```bash
version=0.1.31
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
