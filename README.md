# TexMex

**Live LaTeX preview beside your code, with no LaTeX to install.**

Type on the left and the typeset page keeps up on the right. TexMex fetches its own compiler the first time you use it, so you can skip TeX Live and MiKTeX.

![Typing an equation in VS Code while the TexMex preview typesets it alongside](https://raw.githubusercontent.com/rahul-challa/TexMex/main/docs/assets/live.gif)

[Website](https://rahulchalla.com/TexMex/) · [Report a bug](https://github.com/rahul-challa/TexMex/issues) · [Changelog](https://github.com/rahul-challa/TexMex/blob/main/CHANGELOG.md)

## Get started

1. **Install TexMex** from the Extensions view, or run `code --install-extension RahulChalla.texmex`.
2. **Open a `.tex` file and click the preview button** at the top right of the editor. You can also run `TexMex: Open Live Preview` from the Command Palette.
3. **Let the first compile finish.** TexMex downloads its LaTeX engine once (10 to 22 MB), along with the packages your document uses. Expect the first page to take a minute or so.

After that, pause for a second while typing and the page recompiles.

## What it does

- **Keeps your place.** The page, zoom and scroll position stay put when the preview updates.
- **Compiles on your computer.** Your document isn't uploaded anywhere to be typeset.
- **Fetches only what you need.** Packages are downloaded when a document first asks for them, then cached so you can work offline.
- **Saves the PDF.** Use the download button in the preview toolbar.
- **Explains failures.** `TexMex: Show Compiler Log` has the engine's full output.

## Works with whole projects

Chapters, images, local styles and bibliographies are found relative to your main file. Open the preview from the file with `\documentclass`, then edit any chapter and save it to see the result.

![Editing a chapter of a larger document, saving it, then paging and zooming in the preview](https://raw.githubusercontent.com/rahul-challa/TexMex/main/docs/assets/proj.gif)

## Settings

The defaults work without any changes. The gear in the preview toolbar opens these in VS Code.

| Setting | Default | What it does |
| --- | --- | --- |
| `texmex.updateDelay` | `1000` | How long to wait after you stop typing before recompiling, in milliseconds |
| `texmex.useSystemLatex` | `false` | Compile with the LaTeX you already have installed |
| `texmex.systemLatexPath` | `pdflatex` | Which compiler to run when you use your own, such as `xelatex` or `lualatex` |

There is also an experimental setting, `texmex.enablePeerWork`, which links the previews of two VS Code windows on the same computer. It's off by default and doesn't connect different computers.

## Requirements

- VS Code 1.85 or later
- Windows (x64), macOS (Intel or Apple silicon) or Linux (x64 or arm64)
- An internet connection for the first compile, and whenever a document uses a package for the first time

On other systems, such as Windows for Arm, TexMex works with your own LaTeX install: turn on `texmex.useSystemLatex`.

## If something goes wrong

- **The preview shows an error.** Run `TexMex: Show Compiler Log` to see what LaTeX said.
- **The engine download failed or was interrupted.** Run `TexMex: Reinstall LaTeX Engine`.
- **A change in a chapter isn't showing.** Save the file. Included files are read from disk.

Still stuck? [Open an issue](https://github.com/rahul-challa/TexMex/issues).

## How it works

TexMex runs [Tectonic](https://tectonic-typesetting.github.io/), a complete LaTeX engine in a single file. It downloads the right build for your system from Tectonic's GitHub releases and checks it against a known SHA-256 hash before using it. Pages are drawn with a bundled copy of [PDF.js](https://mozilla.github.io/pdf.js/).

## Contributing

Pull requests are welcome.

```bash
git clone https://github.com/rahul-challa/TexMex.git
cd TexMex
npm install
npm run compile
```

Run `npm run package` to build a `.vsix` you can install and try. See [PUBLISHING.md](https://github.com/rahul-challa/TexMex/blob/main/PUBLISHING.md) for releases.

## License

[MIT](https://github.com/rahul-challa/TexMex/blob/main/LICENSE)
