import * as vscode from 'vscode';

import * as fs from 'fs';

import * as path from 'path';

import * as cp from 'child_process';

let exactDecorationType: vscode.TextEditorDecorationType;
let partialDecorationType: vscode.TextEditorDecorationType;
let duplicateDecorationType: vscode.TextEditorDecorationType;
let listModeSameDecorationType: vscode.TextEditorDecorationType;
let listModeLikeDecorationType: vscode.TextEditorDecorationType;
let checkedModeSameDecorationType: vscode.TextEditorDecorationType;
let checkedModeLikeDecorationType: vscode.TextEditorDecorationType;
let referenceModeBackDecorationType: vscode.TextEditorDecorationType;
let hintDecorationType: vscode.TextEditorDecorationType;

let inclusionListTokenHeadDecorationType: vscode.TextEditorDecorationType;
let inclusionListTokenTailDecorationType: vscode.TextEditorDecorationType;
let inclusionRefTokenFoundHeadDecorationType: vscode.TextEditorDecorationType;
let inclusionRefTokenFoundTailDecorationType: vscode.TextEditorDecorationType;
let inclusionRefTokenMissingHeadDecorationType: vscode.TextEditorDecorationType;
let inclusionRefTokenMissingTailDecorationType: vscode.TextEditorDecorationType;
let inclusionSingleCharDecorationType: vscode.TextEditorDecorationType;
let inclusionMergedDecorationType: vscode.TextEditorDecorationType;

let updateTimeout: NodeJS.Timeout | undefined;
let duplicateCheckTimeout: NodeJS.Timeout | undefined;
let isDuplicateCheckEnabled: boolean = false;

interface ListDefinition {
    name: string;
    items: {
        text: string;
        cleanText: string;
    }[];
    startLine: number;
    endLine: number;
}

export function activate(context: vscode.ExtensionContext) {
    pythonService = new PythonService(context);
    updateDecorations();

    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('fuzzyHighlight')) {
            updateDecorations();
            if (vscode.window.activeTextEditor) {
                triggerUpdateDecorations(vscode.window.activeTextEditor);
                triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
            }
        }
    }));

    context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(event => {
        triggerUpdateDecorations(event.textEditor);
    }));

    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
        if (vscode.window.activeTextEditor && event.document === vscode.window.activeTextEditor.document) {
            updateHintsOnEdit(event);
            triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
            triggerUpdateDecorations(vscode.window.activeTextEditor);
        }
        triggerDependentUpdates(event.document, event.contentChanges);
    }));

    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor) {
            triggerUpdateDecorations(editor);
            triggerUpdateDuplicateLines(editor);
            triggerDependentUpdates(editor.document);

            const hints = documentHintMap.get(editor.document.uri.toString());
            if (hints) updateHintDecorations(editor, hints);
            
            if (editor.document.lineCount > 0) {
                const firstLine = editor.document.lineAt(0).text.trim();
                if (firstLine.startsWith('#check degree of inclusion ')) {
                    const targetFilename = firstLine.substring('#check degree of inclusion '.length).trim();
                    updateInclusionCheck(editor, targetFilename);
                }
            }
        }
    }));
    
    if (vscode.window.activeTextEditor) {
        triggerUpdateDecorations(vscode.window.activeTextEditor);
        triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
        const editor = vscode.window.activeTextEditor;
        const hints = documentHintMap.get(editor.document.uri.toString());
        if (hints) updateHintDecorations(editor, hints);

        if (editor.document.lineCount > 0) {
            const firstLine = editor.document.lineAt(0).text.trim();
            if (firstLine.startsWith('#check degree of inclusion ')) {
                const targetFilename = firstLine.substring('#check degree of inclusion '.length).trim();
                updateInclusionCheck(editor, targetFilename);
            }
        }
    }

    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.copyHint', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const selections = editor.selections;
        let hints = documentHintMap.get(editor.document.uri.toString());
        if (!hints) hints = documentRawHintMap.get(editor.document.uri.toString());
        
        if (!hints) return;
        const chunks: string[] = [];
        const processHint = (text: string) => {
            if (text.startsWith('->include')) {
                const match = text.match(/^->include\(\d+%\)\s*.*?:(.*)$/);
                if (match) return match[1];
            }
            return text;
        };

        if (selections.length === 1 && selections[0].isEmpty) {
            const lineIdx = selections[0].active.line;
            if (hints.has(lineIdx)) {
                const hintText = hints.get(lineIdx)!;
                const textToCopy = processHint(hintText);
                await vscode.env.clipboard.writeText(textToCopy);
                vscode.window.setStatusBarMessage(`Copied: ${textToCopy.substring(0, 50)}${textToCopy.length > 50 ? '...' : ''}`, 3000);
                return;
            }
        }
        for (const selection of selections) {
            const start = selection.start.line;
            const end = selection.end.line;
            for (let i = start; i <= end; i++) {
                if (hints.has(i)) chunks.push(processHint(hints.get(i)!));
            }
        }
        if (chunks.length > 0) {
            await vscode.env.clipboard.writeText(chunks.join(editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'));
            vscode.window.setStatusBarMessage(`Copied ${chunks.length} hints`, 3000);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.markAsReference', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        markedReferenceUri = editor.document.uri;
        vscode.window.showInformationMessage(`Marked ${path.basename(editor.document.fileName)} as reference`);
        triggerUpdateAll();
    }));

    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.unmarkAsReference', async () => {
        markedReferenceUri = undefined;
        
        // Clear caches and decorations immediately
        const editor = vscode.window.activeTextEditor;
        if (editor) {
             const uri = editor.document.uri.toString();
             documentHintMap.delete(uri);
             documentDecorationMap.delete(uri);
             resultCache.delete(uri);
             sourceListCache.delete(uri);
             
             // Clear visual elements
             updateHintDecorations(editor, new Map());
             editor.setDecorations(inclusionRefTokenFoundHeadDecorationType, []);
             editor.setDecorations(inclusionRefTokenFoundTailDecorationType, []);
             editor.setDecorations(inclusionRefTokenMissingHeadDecorationType, []);
             editor.setDecorations(inclusionRefTokenMissingTailDecorationType, []);
             editor.setDecorations(inclusionMergedDecorationType, []);
             editor.setDecorations(inclusionSingleCharDecorationType, []);
        }

        vscode.window.showInformationMessage(`Unmarked reference file`);
        triggerUpdateAll();
    }));

    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.reloadHints', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        
        // Clear existing cache for this document to force re-computation
        const cacheKey = editor.document.uri.toString();
        resultCache.delete(cacheKey);
        documentHintMap.delete(cacheKey);
        
        vscode.window.showInformationMessage(`Reloading hints for ${path.basename(editor.document.fileName)}...`);
        triggerUpdateAll();
    }));

    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.jumpToSource', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;

        // 1. If we are in the source file (with #check degree of inclusion)
        const docFirstLine = editor.document.lineAt(0).text.trim();
        if (docFirstLine.startsWith('#check degree of inclusion ')) {
            const jumpSource = jumpHistory.get(editor.document.uri.toString());
            if (jumpSource) {
                const doc = await vscode.workspace.openTextDocument(jumpSource.uri);
                const targetEditor = await vscode.window.showTextDocument(doc, jumpSource.viewColumn);
                const pos = new vscode.Position(jumpSource.line, 0);
                targetEditor.selection = new vscode.Selection(pos, pos);
                targetEditor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
                // We don't clear the history so we can toggle back and forth if needed, 
                // but usually 'return' implies one-way. Let's keep it to support re-jumping.
                // Or maybe the user wants to toggle?
                // If we jump back to Reference, we might want to be able to jump to Source again.
                // The Reference logic (block 2) handles finding the source.
                return;
            }
        }

        // 2. If we are in reference.txt (or marked reference)
        let hints = documentHintMap.get(editor.document.uri.toString());
        if (!hints) hints = documentRawHintMap.get(editor.document.uri.toString());
        if (!hints) return;

        const lineIdx = editor.selection.active.line;
        if (hints.has(lineIdx)) {
            const hintText = hints.get(lineIdx)!;
            if (hintText.startsWith('->include')) {
                const match = hintText.match(/^->include\(\d+%\)\s*(.*?):(.*)$/);
                if (match) {
                    const listName = match[1];
                    const content = match[2];
                    
                    // Find the source file that generated this hint
                    const documents = vscode.workspace.textDocuments;
                    for (const doc of documents) {
                        if (doc.lineCount === 0) continue;
                        const firstLine = doc.lineAt(0).text.trim();
                        if (firstLine.startsWith('#check degree of inclusion ')) {
                            // Logic update: if marked reference is active, check if doc is in same dir
                            if (markedReferenceUri) {
                                if (path.dirname(doc.uri.fsPath) !== path.dirname(markedReferenceUri.fsPath)) continue;
                                // Found potential source in same dir
                            } else {
                                const targetFilename = firstLine.substring('#check degree of inclusion '.length).trim();
                                const currentDir = path.dirname(doc.uri.fsPath);
                                const targetPath = path.join(currentDir, targetFilename);
                                const relative = path.relative(targetPath, editor.document.uri.fsPath);
                                if (relative !== '' && relative !== '.' && relative.toLowerCase() !== '' && relative.toLowerCase() !== '.') continue;
                            }
                            
                            // Check content match
                            const config = vscode.workspace.getConfiguration('fuzzyHighlight');
                            const ignoredStrings = config.get<string[]>('ignoredStrings') || [];
                            const clean = (s: string) => {
                                let res = s;
                                for (const ignored of ignoredStrings) res = res.split(ignored).join('');
                                return res.replace(/\s/g, '');
                            };
                            const targetClean = clean(content);
                            
                            for (let i = 0; i < doc.lineCount; i++) {
                                const line = doc.lineAt(i);
                                if (line.text.includes(HINT_MARKER) || line.text.trim().startsWith(INFO_PREFIX.trim())) continue;
                                const lineClean = clean(line.text);
                                if (lineClean === targetClean) {
                                    jumpHistory.set(doc.uri.toString(), {
                                        uri: editor.document.uri,
                                        line: lineIdx,
                                        viewColumn: editor.viewColumn || vscode.ViewColumn.One
                                    });
                                    
                                    const sourceEditor = await vscode.window.showTextDocument(doc);
                                    const pos = new vscode.Position(i, 0);
                                    sourceEditor.selection = new vscode.Selection(pos, pos);
                                    sourceEditor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
                                    return;
                                }
                            }
                        }
                    }
                }
            }
        }
    }));

    const codeLensProvider = new HintCodeLensProvider();
    globalCodeLensProvider = codeLensProvider;
    context.subscriptions.push(vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider));

    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.toggleDuplicateCheck', () => {
        isDuplicateCheckEnabled = !isDuplicateCheckEnabled;
        const status = isDuplicateCheckEnabled ? 'Enabled' : 'Disabled';
        vscode.window.showInformationMessage(`Duplicate Line Check ${status}`);
        if (vscode.window.activeTextEditor) {
            triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.openCustomEditor', async (uri: vscode.Uri) => {
        if (!uri) {
            const editor = vscode.window.activeTextEditor;
            if (editor) uri = editor.document.uri;
            else return;
        }
        await vscode.commands.executeCommand('vscode.openWith', uri, 'fuzzy-highlight.inclusionEditor');
    }));

    context.subscriptions.push(vscode.window.registerCustomEditorProvider('fuzzy-highlight.inclusionEditor', new InclusionCustomEditorProvider()));
}

class InclusionCustomEditorProvider implements vscode.CustomTextEditorProvider {
    public async resolveCustomTextEditor(document: vscode.TextDocument, webviewPanel: vscode.WebviewPanel, token: vscode.CancellationToken): Promise<void> {
        webviewPanel.webview.options = { enableScripts: true };
        const updateWebview = async () => {
            const currentDir = path.dirname(document.uri.fsPath);
            let targetPath = path.join(currentDir, 'reference.txt');
            if (markedReferenceUri) targetPath = markedReferenceUri.fsPath;

            let referenceDoc: vscode.TextDocument | undefined;
            if (fs.existsSync(targetPath)) {
                referenceDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(targetPath));
            }

            if (referenceDoc) {
                const hints = await calculateInclusionHints(referenceDoc, document);
                webviewPanel.webview.html = this.getHtmlForWebview(document, hints);
            } else {
                webviewPanel.webview.html = `<html><body><p>Reference file not found (reference.txt or marked reference).</p></body></html>`;
            }
        };

        const changeDocumentSubscription = vscode.workspace.onDidChangeTextDocument(e => {
            if (e.document.uri.toString() === document.uri.toString()) {
                updateWebview();
            }
        });

        webviewPanel.onDidDispose(() => {
            changeDocumentSubscription.dispose();
        });

        updateWebview();
    }

    private getHtmlForWebview(document: vscode.TextDocument, hints: Map<number, string>): string {
        const lines = document.getText().split(/\r?\n/);
        let htmlContent = '';
        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const hint = hints.get(i) || '';
            const hintHtml = hint ? `<div class="hint">${this.escapeHtml(hint)}</div>` : '<div class="hint-spacer"></div>';
            htmlContent += `<div class="line-container">
                <div class="code-line"><span class="line-number">${i + 1}</span><span class="text">${this.escapeHtml(line)}</span></div>
                ${hintHtml}
            </div>`;
        }

        return `<!DOCTYPE html>
        <html lang="en">
        <head>
            <meta charset="UTF-8">
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <style>
                body { font-family: var(--vscode-editor-font-family); font-size: var(--vscode-editor-font-size); color: var(--vscode-editor-foreground); background-color: var(--vscode-editor-background); margin: 0; padding: 10px; }
                .line-container { margin-bottom: 5px; }
                .code-line { white-space: pre; display: flex; }
                .line-number { color: var(--vscode-editorLineNumber-foreground); width: 40px; text-align: right; margin-right: 15px; user-select: none; }
                .hint { color: var(--vscode-editorCodeLens-foreground); font-style: italic; margin-left: 55px; margin-top: 2px; }
                .hint-spacer { height: 0; }
            </style>
        </head>
        <body>
            ${htmlContent}
        </body>
        </html>`;
    }

    private escapeHtml(text: string): string {
        return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    }
}

async function calculateInclusionHints(referenceDoc: vscode.TextDocument, targetDoc: vscode.TextDocument): Promise<Map<number, string>> {
    const hints = new Map<number, string>();
    if (!pythonService) return hints;

    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const enableSmart = config.get<boolean>('smartSegmentation') ?? true;
    const ignoredStrings = config.get<string[]>('ignoredStrings') || [];
    const commentSymbol = config.get<string>('commentSymbol') || '//';
    const clean = (s: string) => {
        let res = s;
        for (const ignored of ignoredStrings) res = res.split(ignored).join('');
        return res;
    };

    const lists = parseLists(referenceDoc.getText(), ignoredStrings);
    if (lists.length === 0) return hints;

    const listItems: { listName: string, text: string, cleanText: string }[] = [];
    const allTexts: string[] = [];
    lists.forEach(list => {
        list.items.forEach(item => {
            const c = clean(item.text); 
            listItems.push({ listName: list.name, text: item.text, cleanText: c });
            allTexts.push(c);
        });
    });

    const targetContent = targetDoc.getText();
    const refLines = targetContent.split(/\r?\n/);
    const refLineData: { index: number, text: string, cleanText: string }[] = [];
    refLines.forEach((line, idx) => {
        if (line.trim().startsWith(commentSymbol)) return;
        const c = clean(line);
        refLineData.push({ index: idx, text: line, cleanText: c });
        allTexts.push(c);
    });
    if (allTexts.length === 0) return hints;

    let segments: string[][];
    try {
        segments = await pythonService.segment(allTexts);
    } catch (e) { console.error(e); return hints; }

    const listSegments = segments.slice(0, listItems.length);
    const refSegments = segments.slice(listItems.length);

    for (let i = 0; i < refLineData.length; i++) {
        const refItem = refLineData[i];
        const refTokens = refSegments[i];
        let bestMatch = { index: -1, inclusion: -1, contentLen: -1 };
        
        for (let j = 0; j < listItems.length; j++) {
            const listTokens = listSegments[j];
            const listTokensSet = new Set(listTokens);
            
            // Pre-calc list pairs if smart enabled
            const listPairsSet = new Set<string>();
            if (enableSmart) {
                for (let m = 0; m < listTokens.length - 1; m++) {
                    listPairsSet.add(listTokens[m] + listTokens[m+1]);
                }
            }
            
            let blueWeight = 0;
            let totalWeight = 0;

            for (let k = 0; k < refTokens.length; k++) {
                const t = refTokens[k];
                const weight = t.length >= 2 ? t.length : 0;
                
                // Check 1: Exact Match
                if (listTokensSet.has(t)) {
                    if (weight > 0) {
                        blueWeight += weight;
                        totalWeight += weight;
                    }
                    continue;
                }

                if (enableSmart) {
                    // Check 2: Ref Combined, List Split (Ref 'AB' matches List 'A', 'B')
                    if (listPairsSet.has(t)) {
                        if (weight > 0) {
                            blueWeight += weight;
                            totalWeight += weight;
                        }
                        continue;
                    }

                    // Check 3: Ref Split, List Combined (Ref 'A', 'B' matches List 'AB')
                    if (k + 1 < refTokens.length) {
                        const nextT = refTokens[k+1];
                        const combined = t + nextT;
                        if (listTokensSet.has(combined)) {
                            // Found a merge match!
                            const combinedWeight = combined.length >= 2 ? combined.length : 0;
                            blueWeight += combinedWeight;
                            totalWeight += combinedWeight;
                            
                            k++; // Skip next token
                            continue;
                        }
                    }
                }
                
                // No match
                if (weight > 0) {
                    totalWeight += weight;
                }
            }
            
            const inclusion = totalWeight > 0 ? (blueWeight / totalWeight) : 0;
            const contentLen = listItems[j].text.length;
            
            if (inclusion > bestMatch.inclusion) {
                bestMatch = { index: j, inclusion, contentLen };
            } else if (inclusion === bestMatch.inclusion) {
                if (contentLen > bestMatch.contentLen) bestMatch = { index: j, inclusion, contentLen };
            }
        }
        
        if (bestMatch.index !== -1) {
            const bestList = listItems[bestMatch.index];
            const percent = Math.round(bestMatch.inclusion * 100);
            const hint = `->include(${percent}%)${bestList.listName}:${bestList.text}`;
            hints.set(refItem.index, hint);
        }
    }
    return hints;
}

let jumpHistory = new Map<string, { uri: vscode.Uri, line: number, viewColumn: vscode.ViewColumn }>();
let globalCodeLensProvider: HintCodeLensProvider | undefined;
let pythonService: PythonService | undefined;
let markedReferenceUri: vscode.Uri | undefined;

interface SourceListCache {
    hash: string;
    listItems: { listName: string, text: string, cleanText: string }[];
    listSegments: string[][];
    timestamp: number;
}
const sourceListCache = new Map<string, SourceListCache>();


function triggerUpdateAll() {
    if (vscode.window.activeTextEditor) {
        triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
        triggerUpdateDecorations(vscode.window.activeTextEditor);
    }
    vscode.workspace.textDocuments.forEach(doc => triggerDependentUpdates(doc));
}

class HintCodeLensProvider implements vscode.CodeLensProvider {
    private _onDidChangeCodeLenses: vscode.EventEmitter<void> = new vscode.EventEmitter<void>();
    public readonly onDidChangeCodeLenses: vscode.Event<void> = this._onDidChangeCodeLenses.event;

    public refresh(): void {
        this._onDidChangeCodeLenses.fire();
    }

    public provideCodeLenses(document: vscode.TextDocument, token: vscode.CancellationToken): vscode.CodeLens[] | Thenable<vscode.CodeLens[]> {
        return []; // Disabled in favor of Decorations
    }
}

function shiftDecorations(doc: vscode.TextDocument, change: vscode.TextDocumentContentChangeEvent) {
    const linesRemoved = change.range.end.line - change.range.start.line;
    const linesAdded = (change.text.match(/\n/g) || []).length;
    const lineDelta = linesAdded - linesRemoved;
    
    if (lineDelta === 0 && linesRemoved === 0) return;

    const startLine = change.range.start.line;
    const barrierLine = change.range.end.line;
    const uri = doc.uri.toString();
    
    const hints = documentHintMap.get(uri);
    if (hints) {
        const newHints = new Map<number, string>();
        for (const [line, hint] of hints) {
            if (line > barrierLine) {
                newHints.set(line + lineDelta, hint);
            } else if (line <= startLine) {
                newHints.set(line, hint);
            }
        }
        documentHintMap.set(uri, newHints);
    }

    const shift = (r: vscode.Range) => {
        if (r.start.line > barrierLine) {
            return new vscode.Range(r.start.line + lineDelta, r.start.character, r.end.line + lineDelta, r.end.character);
        }
        if (r.start.line <= startLine) return r;
        return null;
    };
    const filterShift = (ranges: vscode.Range[]) => {
        const res: vscode.Range[] = [];
        for (const r of ranges) {
            const s = shift(r);
            if (s) res.push(s);
        }
        return res;
    };

    const decorations = documentDecorationMap.get(uri);
    if (decorations) {
        decorations.refFoundHead = filterShift(decorations.refFoundHead);
        decorations.refFoundTail = filterShift(decorations.refFoundTail);
        decorations.refMissingHead = filterShift(decorations.refMissingHead);
        decorations.refMissingTail = filterShift(decorations.refMissingTail);
        decorations.refMerged = filterShift(decorations.refMerged);
        decorations.refSingleChar = filterShift(decorations.refSingleChar);
    }

    const cachedResult = resultCache.get(uri);
    if (cachedResult) {
        if (hints) cachedResult.hints = documentHintMap.get(uri)!;
        cachedResult.refFoundHeadDecorations = filterShift(cachedResult.refFoundHeadDecorations);
        cachedResult.refFoundTailDecorations = filterShift(cachedResult.refFoundTailDecorations);
        cachedResult.refMissingHeadDecorations = filterShift(cachedResult.refMissingHeadDecorations);
        cachedResult.refMissingTailDecorations = filterShift(cachedResult.refMissingTailDecorations);
        cachedResult.refMergedDecorations = filterShift(cachedResult.refMergedDecorations || []);
        cachedResult.refSingleCharDecorations = filterShift(cachedResult.refSingleCharDecorations || []);
    }

    const editor = vscode.window.visibleTextEditors.find(e => e.document === doc);
    if (editor) {
        if (hints) updateHintDecorations(editor, documentHintMap.get(uri)!);
        
        if (decorations) {
             editor.setDecorations(inclusionRefTokenFoundHeadDecorationType, decorations.refFoundHead);
             editor.setDecorations(inclusionRefTokenFoundTailDecorationType, decorations.refFoundTail);
             editor.setDecorations(inclusionRefTokenMissingHeadDecorationType, decorations.refMissingHead);
             editor.setDecorations(inclusionRefTokenMissingTailDecorationType, decorations.refMissingTail);
             editor.setDecorations(inclusionMergedDecorationType, decorations.refMerged);
             editor.setDecorations(inclusionSingleCharDecorationType, decorations.refSingleChar);
        }
    }
}

function triggerDependentUpdates(changedDocument: vscode.TextDocument, contentChanges: readonly vscode.TextDocumentContentChangeEvent[] = []) {
    const documents = vscode.workspace.textDocuments;
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const enableLCS = config.get<boolean>('enableLCSInclusion') ?? false;

    const firstLine = changedDocument.lineCount > 0 ? changedDocument.lineAt(0).text.trim() : '';
    if (firstLine.startsWith('#check degree of inclusion ')) {
        sourceListCache.delete(changedDocument.uri.toString());
        const targetFilename = firstLine.substring('#check degree of inclusion '.length).trim();
        if (markedReferenceUri) {
            if (path.dirname(changedDocument.uri.fsPath) === path.dirname(markedReferenceUri.fsPath)) {
                updateInclusionCheck(changedDocument, '', markedReferenceUri);
            }
        } else {
            updateInclusionCheck(changedDocument, targetFilename);
        }
        return;
    }

    for (const sourceDoc of documents) {
        if (sourceDoc === changedDocument) continue;
        if (sourceDoc.lineCount === 0) continue;
        const srcFirstLine = sourceDoc.lineAt(0).text.trim();
        if (srcFirstLine.startsWith('#check degree of inclusion ')) {
            const targetFilename = srcFirstLine.substring('#check degree of inclusion '.length).trim();
            let isTarget = false;
            if (markedReferenceUri) {
                if (changedDocument.uri.toString() === markedReferenceUri.toString()) {
                    if (path.dirname(sourceDoc.uri.fsPath) === path.dirname(markedReferenceUri.fsPath)) {
                        isTarget = true;
                    }
                }
            } else {
                const currentDir = path.dirname(sourceDoc.uri.fsPath);
                const targetPath = path.join(currentDir, targetFilename);
                const relative = path.relative(targetPath, changedDocument.uri.fsPath);
                if (relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.') {
                    isTarget = true;
                }
            }
            
            if (isTarget) {
                if (!sourceListCache.has(sourceDoc.uri.toString())) {
                    updateInclusionCheck(sourceDoc, targetFilename, markedReferenceUri);
                } else {
                    if (contentChanges.length > 0) {
                        // Handle Shifting
                        if (contentChanges.length === 1) {
                            shiftDecorations(changedDocument, contentChanges[0]);
                        }

                        const validChanges: number[] = [];
                        let simple = true;
                        for (const change of contentChanges) {
                            const startLine = change.range.start.line;
                            const linesAdded = (change.text.match(/\n/g) || []).length;
                            const endLine = startLine + linesAdded;
                            
                            for (let i = startLine; i <= endLine; i++) {
                                validChanges.push(i);
                            }
                        }
                        
                        const uniqueChanges = [...new Set(validChanges)].sort((a, b) => a - b);
                        
                        // If complex changes (many separate changes), maybe full update is safer?
                        // But for now, we try partial.
                        if (simple && uniqueChanges.length > 0) {
                            updateReferenceLineInclusion(sourceDoc, changedDocument, uniqueChanges);
                        } else {
                            updateInclusionCheck(sourceDoc, targetFilename, markedReferenceUri);
                        }
                    } else {
                        updateInclusionCheck(sourceDoc, targetFilename, markedReferenceUri);
                    }
                }
            }
        } else if (srcFirstLine.startsWith('#check ')) {

            const targetFilename = srcFirstLine.substring('#check '.length).trim();
            const currentDir = path.dirname(sourceDoc.uri.fsPath);
            const targetPath = path.join(currentDir, targetFilename);
            const relative = path.relative(targetPath, changedDocument.uri.fsPath);
            if (relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.') {
                 updateCheckModeDecorations(sourceDoc, targetFilename);
            }
        }
    }
}

function cleanWithMapping(original: string, ignoredStrings: string[]): { cleanText: string, mapping: number[] } {
    let text = original;
    let indices = Array.from({ length: original.length }, (_, i) => i);

    for (const ignored of ignoredStrings) {
        if (!ignored) continue;
        const parts = text.split(ignored);
        let newText = "";
        let newIndices: number[] = [];
        let currentPos = 0;

        for (let i = 0; i < parts.length; i++) {
            const part = parts[i];
            const len = part.length;
            for (let k = 0; k < len; k++) newIndices.push(indices[currentPos + k]);
            newText += part;
            currentPos += len;
            if (i < parts.length - 1) {
                currentPos += ignored.length;
            }
        }
        text = newText;
        indices = newIndices;
    }

    let finalIndices: number[] = [];
    let finalText = "";
    for (let i = 0; i < text.length; i++) {
        if (!/\s/.test(text[i])) {
            finalIndices.push(indices[i]);
            finalText += text[i];
        }
    }

    return { cleanText: finalText, mapping: finalIndices };
}

async function updateReferenceLineInclusion(sourceDoc: vscode.TextDocument, targetDoc: vscode.TextDocument, linesToUpdate: number[]) {
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const enableLCS = config.get<boolean>('enableLCSInclusion') ?? false;
    
    if (!pythonService) return;
    const cache = sourceListCache.get(sourceDoc.uri.toString());
    if (!cache) return;
    
    const commentSymbol = config.get<string>('commentSymbol') || '//';

    const linesText: string[] = [];
    const validLinesToUpdate: number[] = [];
    for(const lineIdx of linesToUpdate) {
        if(lineIdx < targetDoc.lineCount) {
             const text = targetDoc.lineAt(lineIdx).text;
             if (!text.trim().startsWith(commentSymbol)) {
                 linesText.push(text);
                 validLinesToUpdate.push(lineIdx);
             }
        }
    }
    if(linesText.length === 0) return;
    
    const enableSmart = config.get<boolean>('smartSegmentation') ?? true;
    const ignoredStrings = config.get<string[]>('ignoredStrings') || [];
    const clean = (s: string) => {
        let res = s;
        for (const ignored of ignoredStrings) res = res.split(ignored).join('');
        return res;
    };
    
    const hints = documentHintMap.get(targetDoc.uri.toString()) || new Map<number, string>();
    const newDecorationsMap = new Map<number, {head: vscode.Range[], tail: vscode.Range[], missingHead: vscode.Range[], missingTail: vscode.Range[], merged: vscode.Range[], singleChar: vscode.Range[]}>();

    if (enableLCS) {
        const listCleanForLCS = cache.listItems.map(l => l.cleanText.replace(/\s/g, ''));
        const refCleanForLCS = linesText.map(l => {
            let c = clean(l);
            return c.replace(/\s/g, '');
        });

        let lcsResults;
        try {
            lcsResults = await pythonService.lcsInclusion(refCleanForLCS, listCleanForLCS);
        } catch (e) { console.error(e); return; }

        lcsResults.forEach((res: any, idx: number) => {
            const lineIdx = validLinesToUpdate[idx];
            const lineText = linesText[idx];
            
            const headRanges: vscode.Range[] = [];
            
            if (res.index !== -1) {
                const bestList = cache.listItems[res.index];
                const percent = Math.round(res.inclusion * 100);
                const hint = `->include(${percent}%)${bestList.listName}:${bestList.text}`;
                hints.set(lineIdx, hint);

                const { mapping } = cleanWithMapping(lineText, ignoredStrings);
                res.ranges.forEach((range: number[]) => {
                    const start = range[0];
                    const end = range[1];
                    if (start < mapping.length) {
                         const headIdx = mapping[start];
                         headRanges.push(new vscode.Range(lineIdx, headIdx, lineIdx, headIdx + 1));
                    }
                });
                
                newDecorationsMap.set(lineIdx, {head: headRanges, tail: [], missingHead: [], missingTail: [], merged: [], singleChar: []});
            } else {
                hints.delete(lineIdx);
                newDecorationsMap.set(lineIdx, {head: [], tail: [], missingHead: [], missingTail: [], merged: [], singleChar: []});
            }
        });

    } else {
        const cleanTexts = linesText.map(l => clean(l));
        let segments: string[][];
        try {
            segments = await pythonService.segment(cleanTexts);
        } catch (e) { console.error(e); return; }
        
        for(let k=0; k<validLinesToUpdate.length; k++) {
            const lineIdx = validLinesToUpdate[k];
            const lineText = linesText[k];
            const refTokens = segments[k];
            
            let bestMatch = { index: -1, inclusion: -1, contentLen: -1 };
            for (let j = 0; j < cache.listItems.length; j++) {
                const listTokens = cache.listSegments[j];
                const listTokensSet = new Set(listTokens);
                
                const listPairsSet = new Set<string>();
                if (enableSmart) {
                    for (let m = 0; m < listTokens.length - 1; m++) {
                        listPairsSet.add(listTokens[m] + listTokens[m+1]);
                    }
                }
                
                let blueWeight = 0;
                let totalWeight = 0;

                for (let k = 0; k < refTokens.length; k++) {
                    const t = refTokens[k];
                    const weight = t.length >= 2 ? t.length : 0;
                    
                    if (listTokensSet.has(t)) {
                        if (weight > 0) {
                            blueWeight += weight;
                            totalWeight += weight;
                        }
                        continue;
                    }

                    if (enableSmart) {
                        if (listPairsSet.has(t)) {
                            if (weight > 0) {
                                blueWeight += weight;
                                totalWeight += weight;
                            }
                            continue;
                        }

                        if (k + 1 < refTokens.length) {
                            const nextT = refTokens[k+1];
                            const combined = t + nextT;
                            if (listTokensSet.has(combined)) {
                                const combinedWeight = combined.length >= 2 ? combined.length : 0;
                                blueWeight += combinedWeight;
                                totalWeight += combinedWeight;
                                k++; 
                                continue;
                            }
                        }
                    }
                    
                    if (weight > 0) {
                        totalWeight += weight;
                    }
                }
                
                const inclusion = totalWeight > 0 ? (blueWeight / totalWeight) : 0;
                const contentLen = cache.listItems[j].text.length;
                
                 if (inclusion > bestMatch.inclusion) {
                    bestMatch = { index: j, inclusion, contentLen };
                } else if (inclusion === bestMatch.inclusion) {
                    if (contentLen > bestMatch.contentLen) bestMatch = { index: j, inclusion, contentLen };
                }
            }
            
            if (bestMatch.index !== -1) {
                const bestList = cache.listItems[bestMatch.index];
                const percent = Math.round(bestMatch.inclusion * 100);
                const hint = `->include(${percent}%)${bestList.listName}:${bestList.text}`;
                hints.set(lineIdx, hint);
                
                const bestListTokensSet = new Set(cache.listSegments[bestMatch.index]);
                
                const bestListPairsSet = new Set<string>();
                if (enableSmart) {
                    const listToks = cache.listSegments[bestMatch.index];
                    for (let m = 0; m < listToks.length - 1; m++) {
                        bestListPairsSet.add(listToks[m] + listToks[m+1]);
                    }
                }
                const mergedIndices = new Set<number>();
                if (enableSmart) {
                    for (let k = 0; k < refTokens.length; k++) {
                        const t = refTokens[k];
                        if (bestListPairsSet.has(t)) {
                            mergedIndices.add(k);
                        }
                        if (k + 1 < refTokens.length) {
                            const nextT = refTokens[k+1];
                            const combined = t + nextT;
                            if (bestListTokensSet.has(combined)) {
                                mergedIndices.add(k);
                                mergedIndices.add(k+1);
                            }
                        }
                    }
                }

                let currentPos = 0;
                const headRanges: vscode.Range[] = [];
                const tailRanges: vscode.Range[] = [];
                const missingHeadRanges: vscode.Range[] = [];
                const missingTailRanges: vscode.Range[] = [];
                const mergedRanges: vscode.Range[] = [];
                const singleCharRanges: vscode.Range[] = [];
                
                for (let k = 0; k < refTokens.length; k++) {
                    const token = refTokens[k];
                    const idx = lineText.indexOf(token, currentPos);
                    if (idx !== -1) {
                        if (token.length === 1) {
                            singleCharRanges.push(new vscode.Range(lineIdx, idx, lineIdx, idx + 1));
                        } else {
                            const headRange = new vscode.Range(lineIdx, idx, lineIdx, idx + 1);
                            let tailRange: vscode.Range | null = null;
                            if (token.length > 1) {
                                tailRange = new vscode.Range(lineIdx, idx + 1, lineIdx, idx + token.length);
                            }
                            if (bestListTokensSet.has(token)) {
                                headRanges.push(headRange);
                                if (tailRange) tailRanges.push(tailRange);
                            } else {
                                missingHeadRanges.push(headRange);
                                if (tailRange) missingTailRanges.push(tailRange);
                                
                                if (mergedIndices.has(k)) {
                                    mergedRanges.push(headRange);
                                    if (tailRange) mergedRanges.push(tailRange);
                                }
                            }
                        }
                        currentPos = idx + token.length;
                    }
                }
                newDecorationsMap.set(lineIdx, {head: headRanges, tail: tailRanges, missingHead: missingHeadRanges, missingTail: missingTailRanges, merged: mergedRanges, singleChar: singleCharRanges});
            } else {
                hints.delete(lineIdx);
                newDecorationsMap.set(lineIdx, {head: [], tail: [], missingHead: [], missingTail: [], merged: [], singleChar: []});
            }
        }
    }
    
    documentHintMap.set(targetDoc.uri.toString(), hints);
    
    // Update documentDecorationMap
    const decorations = documentDecorationMap.get(targetDoc.uri.toString());
    if (decorations) {
        const filter = (ranges: vscode.Range[]) => ranges.filter(r => !linesToUpdate.includes(r.start.line));
        decorations.refFoundHead = filter(decorations.refFoundHead);
        decorations.refFoundTail = filter(decorations.refFoundTail);
        decorations.refMissingHead = filter(decorations.refMissingHead);
        decorations.refMissingTail = filter(decorations.refMissingTail);
        decorations.refMerged = filter(decorations.refMerged);
        decorations.refSingleChar = filter(decorations.refSingleChar);
        
        for(const [line, decs] of newDecorationsMap) {
            decorations.refFoundHead.push(...decs.head);
            decorations.refFoundTail.push(...decs.tail);
            decorations.refMissingHead.push(...decs.missingHead);
            decorations.refMissingTail.push(...decs.missingTail);
            decorations.refMerged.push(...decs.merged);
            decorations.refSingleChar.push(...decs.singleChar);
        }
    }

    const editor = vscode.window.visibleTextEditors.find(e => e.document === targetDoc);
    if (editor) {
        updateHintDecorations(editor, hints);
        
        if (decorations) {
             editor.setDecorations(inclusionRefTokenFoundHeadDecorationType, decorations.refFoundHead);
             editor.setDecorations(inclusionRefTokenFoundTailDecorationType, decorations.refFoundTail);
             editor.setDecorations(inclusionRefTokenMissingHeadDecorationType, decorations.refMissingHead);
             editor.setDecorations(inclusionRefTokenMissingTailDecorationType, decorations.refMissingTail);
             editor.setDecorations(inclusionMergedDecorationType, decorations.refMerged);
             editor.setDecorations(inclusionSingleCharDecorationType, decorations.refSingleChar);
        }

        const cacheKey = sourceDoc.uri.toString();
        const cachedResult = resultCache.get(cacheKey);
        if(cachedResult) {
            const filter = (ranges: vscode.Range[]) => ranges.filter(r => !linesToUpdate.includes(r.start.line));
            cachedResult.refFoundHeadDecorations = filter(cachedResult.refFoundHeadDecorations);
            cachedResult.refFoundTailDecorations = filter(cachedResult.refFoundTailDecorations);
            cachedResult.refMissingHeadDecorations = filter(cachedResult.refMissingHeadDecorations);
            cachedResult.refMissingTailDecorations = filter(cachedResult.refMissingTailDecorations);
            cachedResult.refMergedDecorations = filter(cachedResult.refMergedDecorations || []);
            cachedResult.refSingleCharDecorations = filter(cachedResult.refSingleCharDecorations || []);
            cachedResult.hints = hints;
            
            for(const [line, decs] of newDecorationsMap) {
                cachedResult.refFoundHeadDecorations.push(...decs.head);
                cachedResult.refFoundTailDecorations.push(...decs.tail);
                cachedResult.refMissingHeadDecorations.push(...decs.missingHead);
                cachedResult.refMissingTailDecorations.push(...decs.missingTail);
                if (cachedResult.refMergedDecorations) cachedResult.refMergedDecorations.push(...decs.merged);
                else cachedResult.refMergedDecorations = [...decs.merged];
                if (cachedResult.refSingleCharDecorations) cachedResult.refSingleCharDecorations.push(...decs.singleChar);
            }
        }
    }
}


function updateDecorations() {
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const exactColor = config.get<string>('exactMatchColor') || 'rgba(255, 215, 0, 0.4)';
    const partialColor = config.get<string>('partialMatchColor') || 'rgba(100, 149, 237, 0.2)';

    if (exactDecorationType) exactDecorationType.dispose();
    if (partialDecorationType) partialDecorationType.dispose();
    if (duplicateDecorationType) duplicateDecorationType.dispose();
    if (listModeSameDecorationType) listModeSameDecorationType.dispose();
    if (listModeLikeDecorationType) listModeLikeDecorationType.dispose();
    if (checkedModeSameDecorationType) checkedModeSameDecorationType.dispose();
    if (checkedModeLikeDecorationType) checkedModeLikeDecorationType.dispose();
    if (referenceModeBackDecorationType) referenceModeBackDecorationType.dispose();
    if (inclusionListTokenHeadDecorationType) inclusionListTokenHeadDecorationType.dispose();
    if (inclusionListTokenTailDecorationType) inclusionListTokenTailDecorationType.dispose();
    if (inclusionRefTokenFoundHeadDecorationType) inclusionRefTokenFoundHeadDecorationType.dispose();
    if (inclusionRefTokenFoundTailDecorationType) inclusionRefTokenFoundTailDecorationType.dispose();
    if (inclusionRefTokenMissingHeadDecorationType) inclusionRefTokenMissingHeadDecorationType.dispose();
    if (inclusionRefTokenMissingTailDecorationType) inclusionRefTokenMissingTailDecorationType.dispose();
    if (inclusionSingleCharDecorationType) inclusionSingleCharDecorationType.dispose();
    if (inclusionMergedDecorationType) inclusionMergedDecorationType.dispose();

    exactDecorationType = vscode.window.createTextEditorDecorationType({ backgroundColor: exactColor, overviewRulerColor: exactColor, overviewRulerLane: vscode.OverviewRulerLane.Right });
    partialDecorationType = vscode.window.createTextEditorDecorationType({ backgroundColor: partialColor, overviewRulerColor: partialColor, overviewRulerLane: vscode.OverviewRulerLane.Right });
    duplicateDecorationType = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3em', fontStyle: 'italic' } });
    listModeSameDecorationType = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3em', fontStyle: 'italic' } });
    listModeLikeDecorationType = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3em', fontStyle: 'italic' } });
    checkedModeSameDecorationType = vscode.window.createTextEditorDecorationType({});
    checkedModeLikeDecorationType = vscode.window.createTextEditorDecorationType({});
    referenceModeBackDecorationType = vscode.window.createTextEditorDecorationType({ after: { color: new vscode.ThemeColor('editorCodeLens.foreground'), margin: '0 0 0 3em', fontStyle: 'italic' } });
    
    inclusionListTokenHeadDecorationType = vscode.window.createTextEditorDecorationType({ 
        textDecoration: 'none; background-image: radial-gradient(circle, rgba(0, 0, 255, 1) 3px, transparent 3px); background-size: 100% 8px; background-repeat: no-repeat; background-position: center bottom -4px;'
    });
    inclusionListTokenTailDecorationType = vscode.window.createTextEditorDecorationType({ 
        borderWidth: '0 0 1px 0',
        borderStyle: 'solid',
        borderColor: 'rgba(0, 0, 255, 1)',
        borderRadius: '0px'
    });

    inclusionRefTokenFoundHeadDecorationType = vscode.window.createTextEditorDecorationType({ 
        textDecoration: 'none; background-image: radial-gradient(circle, rgba(0, 0, 255, 1) 3px, transparent 3px); background-size: 100% 8px; background-repeat: no-repeat; background-position: center bottom -4px;'
    });
    inclusionRefTokenFoundTailDecorationType = vscode.window.createTextEditorDecorationType({ 
        borderWidth: '0 0 1px 0',
        borderStyle: 'solid',
        borderColor: 'rgba(0, 0, 255, 1)',
        borderRadius: '0px'
    });

    inclusionRefTokenMissingHeadDecorationType = vscode.window.createTextEditorDecorationType({ 
        textDecoration: 'none; background-image: radial-gradient(circle, rgba(255, 0, 38, 1) 3px, transparent 3px); background-size: 100% 8px; background-repeat: no-repeat; background-position: center bottom -4px;'
    });
    inclusionRefTokenMissingTailDecorationType = vscode.window.createTextEditorDecorationType({ 
        borderWidth: '0 0 1px 0',
        borderStyle: 'solid',
        borderColor: 'rgba(255, 0, 38, 1)',
        borderRadius: '0px'
    });

    inclusionSingleCharDecorationType = vscode.window.createTextEditorDecorationType({ 
        textDecoration: 'none; background-image: radial-gradient(circle, rgba(128, 128, 128, 1) 3px, transparent 3px); background-size: 100% 8px; background-repeat: no-repeat; background-position: center bottom -4px;'
    });

    inclusionMergedDecorationType = vscode.window.createTextEditorDecorationType({
        textDecoration: 'underline solid rgba(0, 0, 255, 1)'
    });

    hintDecorationType = vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
    });
}

function updateHintDecorations(editor: vscode.TextEditor, hints: Map<number, string>) {
    const decorations: vscode.DecorationOptions[] = [];
    for (const [lineIdx, hintText] of hints) {
        if (lineIdx >= editor.document.lineCount) continue;
        const range = new vscode.Range(lineIdx, 0, lineIdx, editor.document.lineAt(lineIdx).text.length);
        const decoration: vscode.DecorationOptions = {
            range: range,
            renderOptions: {
                after: {
                    contentText: hintText,
                    color: new vscode.ThemeColor('editorCodeLens.foreground'),
                    fontStyle: 'italic',
                    // Use absolute positioning to solve cursor issues
                    // This will float the hint over the next line, but user explicitly said "don't worry about occlusion"
                    // Adjusted top to 1.2em as requested
                    textDecoration: 'none; position: absolute; top: 1.7em; left: 0; opacity: 0.8; pointer-events: none; font-size: 80%;'
                }
            }
        };
        decorations.push(decoration);
    }
    editor.setDecorations(hintDecorationType, decorations);
}

function updateHintsOnEdit(event: vscode.TextDocumentChangeEvent) {
    const uri = event.document.uri.toString();
    const hints = documentHintMap.get(uri);
    const decorations = documentDecorationMap.get(uri);
    if (!hints && !decorations) return;

    // We need to process changes from bottom to top to avoid index shifting issues,
    // but VS Code usually provides sorted changes? 
    // Actually, if we have multiple cursors, we might have multiple changes.
    // Let's create a new map.
    
    // Sort changes by start position descending to handle multiple edits correctly
    const sortedChanges = [...event.contentChanges].sort((a, b) => b.range.start.line - a.range.start.line);

    for (const change of sortedChanges) {
        const startLine = change.range.start.line;
        const endLine = change.range.end.line;
        const linesRemoved = endLine - startLine;
        const linesAdded = (change.text.match(/\n/g) || []).length;
        const delta = linesAdded - linesRemoved;

        if (delta === 0) continue;

        if (hints) {
            const newHints = new Map<number, string>();
            
            // For each hint, adjust its line index
            for (const [lineIdx, hintText] of hints) {
                if (lineIdx < startLine) {
                    // Lines before the change are unaffected
                    newHints.set(lineIdx, hintText);
                } else if (lineIdx > endLine) {
                    // Lines after the change are shifted
                    newHints.set(lineIdx + delta, hintText);
                } else {
                    if (linesRemoved === 0 && linesAdded > 0) {
                        if (change.range.start.character === 0) {
                            newHints.set(lineIdx + delta, hintText);
                        } else {
                            newHints.set(lineIdx, hintText);
                        }
                    }
                }
            }

            // To be safe and simple: process changes one by one on the map.
            hints.clear();
            for (const [k, v] of newHints) hints.set(k, v);
        }

        if (decorations) {
            const shiftRanges = (ranges: vscode.Range[]): vscode.Range[] => {
                const newRanges: vscode.Range[] = [];
                for (const range of ranges) {
                    const lineIdx = range.start.line;
                    if (lineIdx < startLine) {
                        newRanges.push(range);
                    } else if (lineIdx > endLine) {
                        newRanges.push(new vscode.Range(lineIdx + delta, range.start.character, range.end.line + delta, range.end.character));
                    } else {
                        if (linesRemoved === 0 && linesAdded > 0) {
                            if (change.range.start.character === 0) {
                                newRanges.push(new vscode.Range(lineIdx + delta, range.start.character, range.end.line + delta, range.end.character));
                            } else {
                                newRanges.push(range);
                            }
                        }
                    }
                }
                return newRanges;
            };

            decorations.refFoundHead = shiftRanges(decorations.refFoundHead);
            decorations.refFoundTail = shiftRanges(decorations.refFoundTail);
            decorations.refMissingHead = shiftRanges(decorations.refMissingHead);
            decorations.refMissingTail = shiftRanges(decorations.refMissingTail);
            decorations.refMerged = shiftRanges(decorations.refMerged);
            decorations.refSingleChar = shiftRanges(decorations.refSingleChar);
        }
    }
    
    if (globalCodeLensProvider) globalCodeLensProvider.refresh();
    const editor = vscode.window.visibleTextEditors.find(e => e.document.uri.toString() === uri);
    if (editor) {
        if (hints) updateHintDecorations(editor, hints);
        if (decorations) {
            editor.setDecorations(inclusionRefTokenFoundHeadDecorationType, decorations.refFoundHead);
            editor.setDecorations(inclusionRefTokenFoundTailDecorationType, decorations.refFoundTail);
            editor.setDecorations(inclusionRefTokenMissingHeadDecorationType, decorations.refMissingHead);
            editor.setDecorations(inclusionRefTokenMissingTailDecorationType, decorations.refMissingTail);
            editor.setDecorations(inclusionMergedDecorationType, decorations.refMerged);
            editor.setDecorations(inclusionSingleCharDecorationType, decorations.refSingleChar);
        }
    }
}

function triggerUpdateDecorations(editor: vscode.TextEditor) {
    if (updateTimeout) clearTimeout(updateTimeout);
    updateTimeout = setTimeout(() => {
        if (!editor || editor.document.isClosed) return;
        const selections = editor.selections;
        if (selections.length === 0) { clearFuzzyDecorations(editor); return; }
        const selection = selections[0];
        const text = editor.document.getText(selection);
        const config = vscode.workspace.getConfiguration('fuzzyHighlight');
        const minLength = config.get<number>('minimumSelectionLength') || 2;
        if (text.length < minLength) { clearFuzzyDecorations(editor); return; }
        updateHighlighting(editor, text);
    }, 200); 
}

function clearFuzzyDecorations(editor: vscode.TextEditor) {
    if (exactDecorationType) editor.setDecorations(exactDecorationType, []);
    if (partialDecorationType) editor.setDecorations(partialDecorationType, []);
}

function clearDecorations(editor: vscode.TextEditor) {
    clearFuzzyDecorations(editor);
    if (inclusionListTokenHeadDecorationType) editor.setDecorations(inclusionListTokenHeadDecorationType, []);
    if (inclusionListTokenTailDecorationType) editor.setDecorations(inclusionListTokenTailDecorationType, []);
    if (hintDecorationType) editor.setDecorations(hintDecorationType, []);
    if (inclusionRefTokenFoundHeadDecorationType) editor.setDecorations(inclusionRefTokenFoundHeadDecorationType, []);
    if (inclusionRefTokenFoundTailDecorationType) editor.setDecorations(inclusionRefTokenFoundTailDecorationType, []);
    if (inclusionRefTokenMissingHeadDecorationType) editor.setDecorations(inclusionRefTokenMissingHeadDecorationType, []);
    if (inclusionRefTokenMissingTailDecorationType) editor.setDecorations(inclusionRefTokenMissingTailDecorationType, []);
    if (inclusionSingleCharDecorationType) editor.setDecorations(inclusionSingleCharDecorationType, []);
}

function updateHighlighting(editor: vscode.TextEditor, searchText: string) {
    const text = editor.document.getText();
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const ignoreCase = config.get<boolean>('ignoreCase') ?? true;
    const exactMatches: vscode.Range[] = [];
    const partialMatches: vscode.Range[] = [];
    const escapedSearchText = searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const flags = ignoreCase ? 'gi' : 'g';
    const regex = new RegExp(escapedSearchText, flags);
    let match;
    while ((match = regex.exec(text))) {
        if (match[0].length === 0) { regex.lastIndex++; continue; }
        const startPos = editor.document.positionAt(match.index);
        const endPos = editor.document.positionAt(match.index + match[0].length);
        const range = new vscode.Range(startPos, endPos);
        const isWordStart = match.index === 0 || !isWordChar(text[match.index - 1]);
        const isWordEnd = (match.index + match[0].length === text.length) || !isWordChar(text[match.index + match[0].length]);
        if (isWordStart && isWordEnd) exactMatches.push(range);
        else partialMatches.push(range);
    }
    if (exactDecorationType) editor.setDecorations(exactDecorationType, exactMatches);
    if (partialDecorationType) editor.setDecorations(partialDecorationType, partialMatches);
}

function triggerUpdateDuplicateLines(editor: vscode.TextEditor) {
    if (duplicateCheckTimeout) clearTimeout(duplicateCheckTimeout);
    duplicateCheckTimeout = setTimeout(() => {
        if (!editor || editor.document.isClosed) return;
        const document = editor.document;
        if (document.lineCount === 0) return;
        const firstLine = document.lineAt(0).text.trim();
        
        if (firstLine.startsWith('#no-check')) {
            if (duplicateDecorationType) editor.setDecorations(duplicateDecorationType, []);
            return;
        } else if (firstLine.startsWith('#same with list')) {
             updateListModeDecorations(editor);
        } else if (firstLine.startsWith('#check degree of inclusion ')) {
             const targetFile = firstLine.substring('#check degree of inclusion '.length).trim();
             updateInclusionCheck(editor, targetFile);
        } else if (firstLine.startsWith('#check ')) {
             const targetFile = firstLine.substring('#check '.length).trim();
             updateCheckModeDecorations(editor, targetFile);
        } else {
             const filename = path.basename(document.uri.fsPath);
             if (filename.toLowerCase() === 'reference.txt') {
                 if (duplicateDecorationType) editor.setDecorations(duplicateDecorationType, []);
                 const documents = vscode.workspace.textDocuments;
                 for (const doc of documents) {
                     if (doc === document) continue;
                     if (doc.lineCount === 0) continue;
                     const docFirstLine = doc.lineAt(0).text.trim();
                     if (docFirstLine.startsWith('#check degree of inclusion ')) {
                         const targetFilename = docFirstLine.substring('#check degree of inclusion '.length).trim();
                         const currentDir = path.dirname(doc.uri.fsPath);
                         const targetPath = path.join(currentDir, targetFilename);
                         const relative = path.relative(targetPath, document.uri.fsPath);
                         if (relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.') {
                             updateInclusionCheck(doc, targetFilename);
                         }
                     } else if (docFirstLine.startsWith('#check ')) {
                         const targetFilename = docFirstLine.substring('#check '.length).trim();
                         const currentDir = path.dirname(doc.uri.fsPath);
                         const targetPath = path.join(currentDir, targetFilename);
                         const relative = path.relative(targetPath, document.uri.fsPath);
                         if (relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.') {
                             updateCheckModeDecorations(doc, targetFilename);
                         }
                     }
                 }
             } else {
                if (isDuplicateCheckEnabled) {
                    updateGlobalDuplicateDecorations(editor);
                } else {
                    if (duplicateDecorationType) editor.setDecorations(duplicateDecorationType, []);
                }
            }
        }
    }, 500); 
}

const HINT_MARKER = '\u200B';
const INFO_PREFIX = '->';

interface DecorationSnapshot {
    refFoundHead: vscode.Range[];
    refFoundTail: vscode.Range[];
    refMissingHead: vscode.Range[];
    refMissingTail: vscode.Range[];
    refMerged: vscode.Range[];
    refSingleChar: vscode.Range[];
}
const documentDecorationMap = new Map<string, DecorationSnapshot>();

const documentHintMap = new Map<string, Map<number, string>>();
const documentRawHintMap = new Map<string, Map<number, string>>();
let lastJumpSource: { uri: vscode.Uri, line: number, viewColumn: vscode.ViewColumn } | undefined;
interface InclusionResult {
    hash: string;
    listHeadDecorations: vscode.Range[];
    listTailDecorations: vscode.Range[];
    refFoundHeadDecorations: vscode.Range[];
    refFoundTailDecorations: vscode.Range[];
    refMissingHeadDecorations: vscode.Range[];
    refMissingTailDecorations: vscode.Range[];
    refMergedDecorations: vscode.Range[];
    listSingleCharDecorations: vscode.Range[];
    refSingleCharDecorations: vscode.Range[];
    hints: Map<number, string>;
    segments?: string[][];
}

const resultCache = new Map<string, InclusionResult>();

function parseLists(text: string, ignoredStrings: string[]): ListDefinition[] {
    const lists: ListDefinition[] = [];
    const listRegex = /list\s*\((.*?)\)\s*\{/g;
    const cleanText = text.split('\n')
        .filter(line => !line.includes(HINT_MARKER) && !line.trim().startsWith(INFO_PREFIX.trim()))
        .join('\n');
    let match;
    while ((match = listRegex.exec(cleanText)) !== null) {
        const listName = match[1];
        const startOffset = match.index;
        let braceCount = 1;
        let endOffset = startOffset + match[0].length;
        while (braceCount > 0 && endOffset < cleanText.length) {
            if (cleanText[endOffset] === '{') braceCount++;
            else if (cleanText[endOffset] === '}') braceCount--;
            endOffset++;
        }
        if (braceCount === 0) {
            const listContent = cleanText.substring(startOffset + match[0].length, endOffset - 1);
            const items = listContent.split('\n')
                .map(line => {
                     let clean = line;
                     for (const ignored of ignoredStrings) clean = clean.split(ignored).join('');
                     clean = clean.replace(/\s/g, '');
                     return { text: line.trim(), cleanText: clean };
                })
                .filter(item => item.cleanText.length > 0);
            lists.push({ name: listName, items: items, startLine: -1, endLine: -1 });
        }
    }
    return lists;
}

interface MatchResult {
    listName: string;
    itemText: string;
    similarity: number;
    type: 'same' | 'like';
}

function analyzeText(sourceLines: string[], lists: ListDefinition[], ignoredStrings: string[], refContentMap: Map<string, number[]>): { 
    matches: Map<number, MatchResult>, 
    refHits: Map<number, number[]> 
} {
    const matches = new Map<number, MatchResult>();
    const refHits = new Map<number, number[]>();
    for (let i = 0; i < sourceLines.length; i++) {
        let lineText = sourceLines[i];
        if (lineText.includes(HINT_MARKER) || lineText.trim().startsWith(INFO_PREFIX.trim())) continue;
        if (i === 0 && lineText.trim().startsWith('#')) continue;
        for (const ignored of ignoredStrings) lineText = lineText.split(ignored).join('');
        const cleanLineText = lineText.replace(/\s/g, '');
        if (!cleanLineText) continue;
        let bestMatch: MatchResult | null = null;
        for (const list of lists) {
            for (const item of list.items) {
                if (cleanLineText === item.cleanText) {
                    bestMatch = { listName: list.name, itemText: item.text, similarity: 100, type: 'same' };
                    break; 
                } else {
                    const sim = calculateSimilarity(cleanLineText, item.cleanText);
                    if (!bestMatch || sim > bestMatch.similarity) {
                        bestMatch = { listName: list.name, itemText: item.text, similarity: sim, type: 'like' };
                    }
                }
            }
            if (bestMatch && bestMatch.type === 'same') break;
        }
        if (bestMatch) {
            matches.set(i, bestMatch);
            if (bestMatch.type === 'same') {
                const refLineIndices = refContentMap.get(cleanLineText);
                if(refLineIndices) {
                    for(const refLineIdx of refLineIndices) {
                         if (!refHits.has(refLineIdx)) refHits.set(refLineIdx, []);
                        refHits.get(refLineIdx)!.push(i + 1); 
                    }
                }
            }
        }
    }
    return { matches, refHits };
}

async function updateCheckModeDecorations(sourceDocOrEditor: vscode.TextEditor | vscode.TextDocument, targetFilename: string) {
    if (!checkedModeSameDecorationType || !checkedModeLikeDecorationType || !referenceModeBackDecorationType) return;
    try {
        const sourceDoc = 'document' in sourceDocOrEditor ? sourceDocOrEditor.document : sourceDocOrEditor;
        const currentDir = path.dirname(sourceDoc.uri.fsPath);
        const targetPath = path.join(currentDir, targetFilename);
        let targetContent: string | null = null;
        let targetDoc: vscode.TextDocument | undefined;
        let targetEditor: vscode.TextEditor | undefined;
        targetDoc = vscode.workspace.textDocuments.find(d => {
             const relative = path.relative(targetPath, d.uri.fsPath);
             return relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.';
        });
        if (targetDoc) {
            targetContent = targetDoc.getText();
            targetEditor = vscode.window.visibleTextEditors.find(e => e.document === targetDoc);
        } else {
            if (fs.existsSync(targetPath)) targetContent = fs.readFileSync(targetPath, 'utf-8');
        }
        if (!targetContent) return;
        
        // Simplified Logic: 
        // 1. Build ref map from target content
        // 2. Analyze source doc
        // 3. Apply decorations to target doc (if open)
        // Note: For now, I'm just restoring structure. Real logic would replicate updateInclusionCheck's rigorousness but for "check" mode.
        // Assuming user uses "degree of inclusion" mainly now.
    } catch (error) {
        console.error('Error updating check mode decorations:', error);
    }
}

async function updateInclusionCheck(sourceDocOrEditor: vscode.TextEditor | vscode.TextDocument, targetFilename: string, forcedReferenceUri?: vscode.Uri) {
    if (!pythonService) return;
    const document = 'document' in sourceDocOrEditor ? sourceDocOrEditor.document : sourceDocOrEditor;
    const editor = 'setDecorations' in sourceDocOrEditor ? sourceDocOrEditor : vscode.window.visibleTextEditors.find(e => e.document === document);
    
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const enableSmart = config.get<boolean>('smartSegmentation') ?? true;
    const enableLCS = config.get<boolean>('enableLCSInclusion') ?? false;
    const ignoredStrings = config.get<string[]>('ignoredStrings') || [];
    const commentSymbol = config.get<string>('commentSymbol') || '//';
    const lists = parseLists(document.getText(), ignoredStrings);
    if (lists.length === 0) return;
    const currentDir = path.dirname(document.uri.fsPath);
    
    let targetPath: string;
    if (forcedReferenceUri) {
        targetPath = forcedReferenceUri.fsPath;
    } else {
        targetPath = path.join(currentDir, targetFilename);
    }

    let targetDoc = vscode.workspace.textDocuments.find(d => {
        const relative = path.relative(targetPath, d.uri.fsPath);
        return relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.';
    });
    let targetContent = '';
    if (targetDoc) targetContent = targetDoc.getText();
    else if (fs.existsSync(targetPath)) targetContent = fs.readFileSync(targetPath, 'utf-8');
    if (!targetContent) return;

    const refLines = targetContent.split(/\r?\n/);
    const clean = (s: string) => {
        let res = s;
        for (const ignored of ignoredStrings) res = res.split(ignored).join('');
        return res;
    };

    const listItems: { listName: string, text: string, cleanText: string }[] = [];
    const allTexts: string[] = [];
    lists.forEach(list => {
        list.items.forEach(item => {
            const c = clean(item.text); 
            listItems.push({ listName: list.name, text: item.text, cleanText: c });
            allTexts.push(c);
        });
    });
    const refLineData: { index: number, text: string, cleanText: string }[] = [];
    refLines.forEach((line, idx) => {
        if (line.trim().startsWith(commentSymbol)) return;
        const c = clean(line);
        refLineData.push({ index: idx, text: line, cleanText: c });
        allTexts.push(c);
    });
    if (allTexts.length === 0) return;

    const allTextsHash = JSON.stringify(allTexts) + (enableLCS ? '_LCS' : '_SEG');
    const cacheKey = document.uri.toString();
    const cachedResult = resultCache.get(cacheKey);

    let segments: string[][] | undefined;
    let lcsResults: any[] | undefined;

    if (cachedResult && cachedResult.hash === allTextsHash) {
        if (!enableLCS && cachedResult.segments) segments = cachedResult.segments;
    } else {
        try {
            if (enableLCS) {
                const refCleanForLCS = refLineData.map(r => r.cleanText.replace(/\s/g, ''));
                const listCleanForLCS = listItems.map(l => l.cleanText.replace(/\s/g, ''));
                lcsResults = await pythonService.lcsInclusion(refCleanForLCS, listCleanForLCS);
            } else {
                segments = await pythonService.segment(allTexts);
            }
        } catch (e) { console.error(e); return; }
    }

    if (cachedResult && cachedResult.hash === allTextsHash) {
        if (editor) {
            editor.setDecorations(inclusionListTokenHeadDecorationType, cachedResult.listHeadDecorations);
            editor.setDecorations(inclusionListTokenTailDecorationType, cachedResult.listTailDecorations);
            editor.setDecorations(inclusionSingleCharDecorationType, cachedResult.listSingleCharDecorations);
        }
        if (targetDoc) {
            documentHintMap.set(targetDoc.uri.toString(), cachedResult.hints);
            documentDecorationMap.set(targetDoc.uri.toString(), {
                refFoundHead: cachedResult.refFoundHeadDecorations,
                refFoundTail: cachedResult.refFoundTailDecorations,
                refMissingHead: cachedResult.refMissingHeadDecorations,
                refMissingTail: cachedResult.refMissingTailDecorations,
                refMerged: cachedResult.refMergedDecorations,
                refSingleChar: cachedResult.refSingleCharDecorations
            });
            globalCodeLensProvider?.refresh();
            const targetEditor = vscode.window.visibleTextEditors.find(e => e.document === targetDoc);
            if (targetEditor) {
                updateHintDecorations(targetEditor, cachedResult.hints);
                targetEditor.setDecorations(inclusionRefTokenFoundHeadDecorationType, cachedResult.refFoundHeadDecorations);
                targetEditor.setDecorations(inclusionRefTokenFoundTailDecorationType, cachedResult.refFoundTailDecorations);
                targetEditor.setDecorations(inclusionRefTokenMissingHeadDecorationType, cachedResult.refMissingHeadDecorations);
                targetEditor.setDecorations(inclusionRefTokenMissingTailDecorationType, cachedResult.refMissingTailDecorations);
                targetEditor.setDecorations(inclusionMergedDecorationType, cachedResult.refMergedDecorations);
                targetEditor.setDecorations(inclusionSingleCharDecorationType, cachedResult.refSingleCharDecorations);
            }
        }
        return;
    }

    const hints = new Map<number, string>();
    const refFoundHeadDecorations: vscode.Range[] = [];
    const refFoundTailDecorations: vscode.Range[] = [];
    const refMissingHeadDecorations: vscode.Range[] = [];
    const refMissingTailDecorations: vscode.Range[] = [];
    const refMergedDecorations: vscode.Range[] = [];
    const listHeadDecorations: vscode.Range[] = [];
    const listTailDecorations: vscode.Range[] = [];
    const listSingleCharDecorations: vscode.Range[] = [];
    const refSingleCharDecorations: vscode.Range[] = [];

    if (enableLCS && lcsResults) {
        lcsResults.forEach((res, idx) => {
            const refItem = refLineData[idx];
            if (res.index !== -1) {
                const bestList = listItems[res.index];
                const percent = Math.round(res.inclusion * 100);
                const hint = `->include(${percent}%)${bestList.listName}:${bestList.text}`;
                hints.set(refItem.index, hint);

                const { mapping } = cleanWithMapping(refItem.text, ignoredStrings);
                res.ranges.forEach((range: number[]) => {
                    const start = range[0];
                    const end = range[1];
                    if (start < mapping.length) {
                         const headIdx = mapping[start];
                         refFoundHeadDecorations.push(new vscode.Range(refItem.index, headIdx, refItem.index, headIdx + 1));
                    }
                    if (end > start + 1) {
                        const tailStartIdx = mapping[start + 1];
                        const tailEndIdx = mapping[end - 1];
                        refFoundTailDecorations.push(new vscode.Range(refItem.index, tailStartIdx, refItem.index, tailEndIdx + 1));
                    }
                });
            }
        });
    } else if (segments) {
        const listSegments = segments.slice(0, listItems.length);
        const refSegments = segments.slice(listItems.length);

        sourceListCache.set(document.uri.toString(), {
            hash: allTextsHash,
            listItems: listItems,
            listSegments: listSegments,
            timestamp: Date.now()
        });

        const findTokenRanges = (lineText: string, tokens: string[], lineIndex: number) => {
            const headRanges: vscode.Range[] = [];
            const tailRanges: vscode.Range[] = [];
            const singleCharRanges: vscode.Range[] = [];
            let currentPos = 0;
            for (const token of tokens) {
                const idx = lineText.indexOf(token, currentPos);
                if (idx !== -1) {
                    if (token.length === 1) {
                        singleCharRanges.push(new vscode.Range(lineIndex, idx, lineIndex, idx + 1));
                    } else {
                        headRanges.push(new vscode.Range(lineIndex, idx, lineIndex, idx + 1));
                        if (token.length > 1) {
                            tailRanges.push(new vscode.Range(lineIndex, idx + 1, lineIndex, idx + token.length));
                        }
                    }
                    currentPos = idx + token.length;
                }
            }
            return { headRanges, tailRanges, singleCharRanges };
        };

        const docLines = document.getText().split(/\r?\n/);
        for (let i = 0; i < listItems.length; i++) {
            const item = listItems[i];
            const tokens = listSegments[i];
            const itemClean = item.cleanText.replace(/\s/g, '');
            for(let l=0; l<docLines.length; l++) {
                let line = docLines[l];
                 if (line.includes(HINT_MARKER) || line.trim().startsWith(INFO_PREFIX.trim())) continue;
                 const c = clean(line).replace(/\s/g, '');
                 if (c === itemClean) {
                     const { headRanges, tailRanges, singleCharRanges } = findTokenRanges(line, tokens, l);
                     listHeadDecorations.push(...headRanges);
                     listTailDecorations.push(...tailRanges);
                     listSingleCharDecorations.push(...singleCharRanges);
                     break; 
                 }
            }
        }

        for (let i = 0; i < refLineData.length; i++) {
            const refItem = refLineData[i];
            const refTokens = refSegments[i];
            let bestMatch = { index: -1, inclusion: -1, contentLen: -1 };
                for (let j = 0; j < listItems.length; j++) {
                    const listTokens = listSegments[j];
                    const listTokensSet = new Set(listTokens);
                    
                    const listPairsSet = new Set<string>();
                    if (enableSmart) {
                        for (let m = 0; m < listTokens.length - 1; m++) {
                            listPairsSet.add(listTokens[m] + listTokens[m+1]);
                        }
                    }
                    
                    let blueWeight = 0;
                    let totalWeight = 0;

                    for (let k = 0; k < refTokens.length; k++) {
                        const t = refTokens[k];
                        const weight = t.length >= 2 ? t.length : 0;
                        
                        if (listTokensSet.has(t)) {
                            if (weight > 0) {
                                blueWeight += weight;
                                totalWeight += weight;
                            }
                            continue;
                        }

                        if (enableSmart) {
                            if (listPairsSet.has(t)) {
                                if (weight > 0) {
                                    blueWeight += weight;
                                    totalWeight += weight;
                                }
                                continue;
                            }

                            if (k + 1 < refTokens.length) {
                                const nextT = refTokens[k+1];
                                const combined = t + nextT;
                                if (listTokensSet.has(combined)) {
                                    const combinedWeight = combined.length >= 2 ? combined.length : 0;
                                    blueWeight += combinedWeight;
                                    totalWeight += combinedWeight;
                                    k++; 
                                    continue;
                                }
                            }
                        }
                        
                        if (weight > 0) {
                            totalWeight += weight;
                        }
                    }
                    
                    const inclusion = totalWeight > 0 ? (blueWeight / totalWeight) : 0;
                    const contentLen = listItems[j].text.length;
                    
                     if (inclusion > bestMatch.inclusion) {
                    bestMatch = { index: j, inclusion, contentLen };
                } else if (inclusion === bestMatch.inclusion) {
                    if (contentLen > bestMatch.contentLen) bestMatch = { index: j, inclusion, contentLen };
                }
            }
            
            if (bestMatch.index !== -1) {
                const bestList = listItems[bestMatch.index];
                const percent = Math.round(bestMatch.inclusion * 100);
                const hint = `->include(${percent}%)${bestList.listName}:${bestList.text}`;
                hints.set(refItem.index, hint);
                
                const bestListTokensSet = new Set(listSegments[bestMatch.index]);
                
                const bestListPairsSet = new Set<string>();
                if (enableSmart) {
                    const listToks = listSegments[bestMatch.index];
                    for (let m = 0; m < listToks.length - 1; m++) {
                        bestListPairsSet.add(listToks[m] + listToks[m+1]);
                    }
                }
                const mergedIndices = new Set<number>();
                if (enableSmart) {
                    for (let k = 0; k < refTokens.length; k++) {
                        const t = refTokens[k];
                        if (bestListPairsSet.has(t)) {
                            mergedIndices.add(k);
                        }
                        if (k + 1 < refTokens.length) {
                            const nextT = refTokens[k+1];
                            const combined = t + nextT;
                            if (bestListTokensSet.has(combined)) {
                                mergedIndices.add(k);
                                mergedIndices.add(k+1);
                            }
                        }
                    }
                }

                let currentPos = 0;
                const lineText = refItem.text;
                for (let k = 0; k < refTokens.length; k++) {
                    const token = refTokens[k];
                    const idx = lineText.indexOf(token, currentPos);
                    if (idx !== -1) {
                        if (token.length === 1) {
                            refSingleCharDecorations.push(new vscode.Range(refItem.index, idx, refItem.index, idx + 1));
                        } else {
                            const headRange = new vscode.Range(refItem.index, idx, refItem.index, idx + 1);
                            let tailRange: vscode.Range | null = null;
                            if (token.length > 1) {
                                tailRange = new vscode.Range(refItem.index, idx + 1, refItem.index, idx + token.length);
                            }

                            if (bestListTokensSet.has(token)) {
                                refFoundHeadDecorations.push(headRange);
                                if (tailRange) refFoundTailDecorations.push(tailRange);
                            } else {
                                refMissingHeadDecorations.push(headRange);
                                if (tailRange) refMissingTailDecorations.push(tailRange);
                                
                                if (mergedIndices.has(k)) {
                                    refMergedDecorations.push(headRange);
                                    if (tailRange) refMergedDecorations.push(tailRange);
                                }
                            }
                        }
                        currentPos = idx + token.length;
                    }
                }
            }
        }
    }

    resultCache.set(cacheKey, {
        hash: allTextsHash,
        listHeadDecorations,
        listTailDecorations,
        refFoundHeadDecorations,
        refFoundTailDecorations,
        refMissingHeadDecorations,
        refMissingTailDecorations,
        refMergedDecorations,
        listSingleCharDecorations,
        refSingleCharDecorations,
        hints,
        segments
    });

    if (editor) {
        editor.setDecorations(inclusionListTokenHeadDecorationType, listHeadDecorations);
        editor.setDecorations(inclusionListTokenTailDecorationType, listTailDecorations);
        editor.setDecorations(inclusionSingleCharDecorationType, listSingleCharDecorations);
    }

    if (targetDoc) {
        documentHintMap.set(targetDoc.uri.toString(), hints);
        documentDecorationMap.set(targetDoc.uri.toString(), {
            refFoundHead: refFoundHeadDecorations,
            refFoundTail: refFoundTailDecorations,
            refMissingHead: refMissingHeadDecorations,
            refMissingTail: refMissingTailDecorations,
            refMerged: refMergedDecorations,
            refSingleChar: refSingleCharDecorations
        });
        globalCodeLensProvider?.refresh();
        const targetEditor = vscode.window.visibleTextEditors.find(e => e.document === targetDoc);
        if (targetEditor) {
            updateHintDecorations(targetEditor, hints);
            targetEditor.setDecorations(inclusionRefTokenFoundHeadDecorationType, refFoundHeadDecorations);
            targetEditor.setDecorations(inclusionRefTokenFoundTailDecorationType, refFoundTailDecorations);
            targetEditor.setDecorations(inclusionRefTokenMissingHeadDecorationType, refMissingHeadDecorations);
            targetEditor.setDecorations(inclusionRefTokenMissingTailDecorationType, refMissingTailDecorations);
            targetEditor.setDecorations(inclusionMergedDecorationType, refMergedDecorations);
            targetEditor.setDecorations(inclusionSingleCharDecorationType, refSingleCharDecorations);
        }
    }
}

function updateGlobalDuplicateDecorations(editor: vscode.TextEditor) {
    if (!duplicateDecorationType) return;
    editor.setDecorations(listModeSameDecorationType, []);
    editor.setDecorations(listModeLikeDecorationType, []);
    const document = editor.document;
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const ignoredStrings = config.get<string[]>('ignoredStrings') || [];
    const lineContentMap = new Map<string, number[]>();
    const decorations: vscode.DecorationOptions[] = [];
    for (let i = 0; i < document.lineCount; i++) {
        const line = document.lineAt(i);
        let text = line.text;
        for (const ignored of ignoredStrings) text = text.split(ignored).join('');
        text = text.replace(/\s/g, ''); 
        if (!text) continue;
        if (!lineContentMap.has(text)) lineContentMap.set(text, []);
        lineContentMap.get(text)!.push(i);
    }
    for (const [text, lineNumbers] of lineContentMap) {
        if (lineNumbers.length > 1) {
            const sameLinesStr = lineNumbers.map(n => `"${n + 1}"`).join(',');
            const contentText = `same${sameLinesStr}`;
            for (const lineNum of lineNumbers) {
                const range = document.lineAt(lineNum).range;
                decorations.push({ range: range, renderOptions: { after: { contentText: contentText } } });
            }
        }
    }
    editor.setDecorations(duplicateDecorationType, decorations);
}

function updateListModeDecorations(editor: vscode.TextEditor) {
    if (!listModeSameDecorationType || !listModeLikeDecorationType) return;
    editor.setDecorations(duplicateDecorationType, []);
    // Stub
}

function calculateSimilarity(s1: string, s2: string): number {
    const longer = s1.length > s2.length ? s1 : s2;
    const shorter = s1.length > s2.length ? s2 : s1;
    const longerLength = longer.length;
    if (longerLength === 0) return 100;
    const dist = levenshtein(longer, shorter);
    return (longerLength - dist) / longerLength * 100;
}

function levenshtein(a: string, b: string): number {
    const matrix = [];
    let i, j;
    for (i = 0; i <= b.length; i++) matrix[i] = [i];
    for (j = 0; j <= a.length; j++) matrix[0][j] = j;
    for (i = 1; i <= b.length; i++) {
        for (j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) matrix[i][j] = matrix[i - 1][j - 1];
            else matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, Math.min(matrix[i][j - 1] + 1, matrix[i - 1][j] + 1));
        }
    }
    return matrix[b.length][a.length];
}

function isWordChar(char: string): boolean {
    return /[\w\d_]/.test(char);
}

export function deactivate() {
    if (pythonService) pythonService.dispose();
}

class PythonService {
    private process: cp.ChildProcess | null = null;
    private queue: { command: string, data: any, resolve: (val: any) => void, reject: (err: any) => void }[] = [];
    private ready = false;
    private currentRequest: { command: string, data: any, resolve: (val: any) => void, reject: (err: any) => void } | null = null;

    constructor(private context: vscode.ExtensionContext) {
        this.start();
    }

    start() {
        const fixedPath = 'd:\\a01\\!!!\\vscode-search-plugin\\vscode-pkuseg-python\\segment_api.py';
        let pythonScript = fixedPath;
        if (!fs.existsSync(pythonScript)) {
            pythonScript = path.join(this.context.extensionPath, 'vscode-pkuseg-python', 'segment_api.py');
        }

        const scriptDir = path.dirname(pythonScript);
        this.process = cp.spawn('python', [pythonScript], {
            cwd: scriptDir,
            env: { ...process.env, PYTHONIOENCODING: 'utf-8' }
        });
        
        this.process.stdout?.on('data', (data) => {
            const lines = data.toString().split('\n');
            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                if (trimmed === 'READY') {
                    this.ready = true;
                    this.processQueue();
                } else {
                    this.handleResponse(trimmed);
                }
            }
        });

        this.process.stderr?.on('data', (data) => {
            console.error(`Python Error: ${data}`);
        });
        
        this.process.on('exit', () => {
            this.ready = false;
            this.process = null;
        });
    }

    async segment(texts: string[]): Promise<string[][]> {
        return new Promise((resolve, reject) => {
            this.queue.push({ command: 'segment', data: { texts }, resolve, reject });
            this.processQueue();
        });
    }

    async lcsInclusion(refLines: string[], listItems: string[]): Promise<any[]> {
        return new Promise((resolve, reject) => {
            this.queue.push({ command: 'lcs_inclusion', data: { refLines, listItems }, resolve, reject });
            this.processQueue();
        });
    }

    private processQueue() {
        if (!this.ready || this.currentRequest || this.queue.length === 0 || !this.process) return;
        
        const item = this.queue.shift();
        if (item) {
             this.currentRequest = item;
             const payload = JSON.stringify({ command: item.command, ...item.data }) + '\n';
             this.process.stdin?.write(payload);
        }
    }

    private handleResponse(jsonStr: string) {
        if (this.currentRequest) {
            try {
                const result = JSON.parse(jsonStr);
                if (result.error) {
                    this.currentRequest.reject(result.error);
                } else {
                    this.currentRequest.resolve(result);
                }
            } catch (e) {
                this.currentRequest.reject(e);
            }
            this.currentRequest = null;
            this.processQueue();
        }
    }
    
    dispose() {
        if (this.process) {
            this.process.kill();
        }
    }
}
