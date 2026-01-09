import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

let exactDecorationType: vscode.TextEditorDecorationType;
let partialDecorationType: vscode.TextEditorDecorationType;
let duplicateDecorationType: vscode.TextEditorDecorationType;
let listModeSameDecorationType: vscode.TextEditorDecorationType;
let listModeLikeDecorationType: vscode.TextEditorDecorationType;
let checkedModeSameDecorationType: vscode.TextEditorDecorationType;
let checkedModeLikeDecorationType: vscode.TextEditorDecorationType;
let referenceModeBackDecorationType: vscode.TextEditorDecorationType;

let updateTimeout: NodeJS.Timeout | undefined;
let duplicateCheckTimeout: NodeJS.Timeout | undefined;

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
    // Initialize decorations
    updateDecorations();

    // Subscribe to configuration changes
    context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('fuzzyHighlight')) {
            updateDecorations();
            if (vscode.window.activeTextEditor) {
                triggerUpdateDecorations(vscode.window.activeTextEditor);
                triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
            }
        }
    }));

    // Subscribe to selection changes
    context.subscriptions.push(vscode.window.onDidChangeTextEditorSelection(event => {
        triggerUpdateDecorations(event.textEditor);
    }));

    // Subscribe to document changes
    context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(event => {
        if (vscode.window.activeTextEditor && event.document === vscode.window.activeTextEditor.document) {
            triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
            triggerUpdateDecorations(vscode.window.activeTextEditor);
        }
        // Also trigger updates for any other editors that might be checking this document
        triggerDependentUpdates(event.document);
    }));

    // Subscribe to active editor changes
    context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
        if (editor) {
            triggerUpdateDecorations(editor);
            triggerUpdateDuplicateLines(editor);
            // Also trigger updates if this new editor is the target of another open editor
            triggerDependentUpdates(editor.document);
        }
    }));
    
    // Initial trigger
    if (vscode.window.activeTextEditor) {
        triggerUpdateDecorations(vscode.window.activeTextEditor);
        triggerUpdateDuplicateLines(vscode.window.activeTextEditor);
    }

    // Register Copy Hint Command
    context.subscriptions.push(vscode.commands.registerCommand('fuzzy-highlight.copyHint', async () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
            return;
        }

        const selections = editor.selections;
        const hints = documentRawHintMap.get(editor.document.uri.toString());
        
        if (!hints) {
             return;
        }

        const chunks: string[] = [];

        // Check if we are only copying a single selection
        if (selections.length === 1 && selections[0].isEmpty) {
            const lineIdx = selections[0].active.line;
            if (hints.has(lineIdx)) {
                const hintText = hints.get(lineIdx)!;
                await vscode.env.clipboard.writeText(hintText);
                vscode.window.setStatusBarMessage(`Copied hint: ${hintText}`, 3000);
                return;
            }
        }

        // Multi-line / Selection Logic
        for (const selection of selections) {
            const start = selection.start.line;
            const end = selection.end.line;
            
            // Collect hints for lines in selection
            for (let i = start; i <= end; i++) {
                if (hints.has(i)) {
                     chunks.push(hints.get(i)!);
                }
            }
        }
        
        if (chunks.length > 0) {
            await vscode.env.clipboard.writeText(chunks.join(editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n'));
            vscode.window.setStatusBarMessage(`Copied ${chunks.length} hints`, 3000);
        }
    }));

    // Register CodeLens Provider
    const codeLensProvider = new HintCodeLensProvider();
    globalCodeLensProvider = codeLensProvider;
    context.subscriptions.push(vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider));
}

let globalCodeLensProvider: HintCodeLensProvider | undefined;

class HintCodeLensProvider implements vscode.CodeLensProvider {
    private _onDidChangeCodeLenses: vscode.EventEmitter<void> = new vscode.EventEmitter<void>();
    public readonly onDidChangeCodeLenses: vscode.Event<void> = this._onDidChangeCodeLenses.event;

    public refresh(): void {
        this._onDidChangeCodeLenses.fire();
    }

    public provideCodeLenses(document: vscode.TextDocument, token: vscode.CancellationToken): vscode.CodeLens[] | Thenable<vscode.CodeLens[]> {
        const hints = documentHintMap.get(document.uri.toString());
        if (!hints) return [];

        const config = vscode.workspace.getConfiguration('fuzzyHighlight');
        const hintPosition = config.get<string>('hintPosition') || 'nextLine';

        // Only provide CodeLens if in nextLine mode
        if (hintPosition !== 'nextLine') return [];

        const codeLenses: vscode.CodeLens[] = [];
        for (const [lineIdx, hintText] of hints) {
             // We want to show it BELOW lineIdx.
             // So we attach to lineIdx + 1.
             if (lineIdx + 1 < document.lineCount) {
                 const range = new vscode.Range(lineIdx + 1, 0, lineIdx + 1, 0);
                 const cmd = {
                     title: hintText,
                     command: '', 
                     tooltip: 'Hint Information'
                 };
                 codeLenses.push(new vscode.CodeLens(range, cmd));
             }
        }
        return codeLenses;
    }
}

function triggerDependentUpdates(changedDocument: vscode.TextDocument) {
    const documents = vscode.workspace.textDocuments;
    for (const doc of documents) {
        if (doc === changedDocument) continue;
        if (doc.lineCount === 0) continue;

        const firstLine = doc.lineAt(0).text.trim();
        if (firstLine.startsWith('#check ')) {
            const targetFilename = firstLine.substring('#check '.length).trim();
            const currentDir = path.dirname(doc.uri.fsPath);
            const targetPath = path.join(currentDir, targetFilename);
            
            // Check if the changed document matches the target
            const relative = path.relative(targetPath, changedDocument.uri.fsPath);
            if (relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.') {
                 updateCheckModeDecorations(doc, targetFilename);
            }
        }
    }
}

function updateDecorations() {
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const exactColor = config.get<string>('exactMatchColor') || 'rgba(255, 215, 0, 0.4)';
    const partialColor = config.get<string>('partialMatchColor') || 'rgba(100, 149, 237, 0.2)';

    // Dispose old decorations if they exist
    if (exactDecorationType) { exactDecorationType.dispose(); }
    if (partialDecorationType) { partialDecorationType.dispose(); }
    if (duplicateDecorationType) { duplicateDecorationType.dispose(); }
    if (listModeSameDecorationType) { listModeSameDecorationType.dispose(); }
    if (listModeLikeDecorationType) { listModeLikeDecorationType.dispose(); }
    if (checkedModeSameDecorationType) { checkedModeSameDecorationType.dispose(); }
    if (checkedModeLikeDecorationType) { checkedModeLikeDecorationType.dispose(); }
    if (referenceModeBackDecorationType) { referenceModeBackDecorationType.dispose(); }

    exactDecorationType = vscode.window.createTextEditorDecorationType({
        backgroundColor: exactColor,
        overviewRulerColor: exactColor,
        overviewRulerLane: vscode.OverviewRulerLane.Right
    });

    partialDecorationType = vscode.window.createTextEditorDecorationType({
        backgroundColor: partialColor,
        overviewRulerColor: partialColor,
        overviewRulerLane: vscode.OverviewRulerLane.Right
    });

    duplicateDecorationType = vscode.window.createTextEditorDecorationType({
        after: {
            color: new vscode.ThemeColor('editorCodeLens.foreground'),
            margin: '0 0 0 3em',
            fontStyle: 'italic'
        }
    });

    listModeSameDecorationType = vscode.window.createTextEditorDecorationType({
        after: {
            color: new vscode.ThemeColor('editorCodeLens.foreground'),
            margin: '0 0 0 3em',
            fontStyle: 'italic'
        }
    });

    listModeLikeDecorationType = vscode.window.createTextEditorDecorationType({
        after: {
            color: new vscode.ThemeColor('editorCodeLens.foreground'), // Maybe different color?
            margin: '0 0 0 3em',
            fontStyle: 'italic'
        }
    });

    checkedModeSameDecorationType = vscode.window.createTextEditorDecorationType({});

    checkedModeLikeDecorationType = vscode.window.createTextEditorDecorationType({});

    referenceModeBackDecorationType = vscode.window.createTextEditorDecorationType({
        after: {
            color: new vscode.ThemeColor('editorCodeLens.foreground'),
            margin: '0 0 0 3em',
            fontStyle: 'italic'
        }
    });
}

function triggerUpdateDecorations(editor: vscode.TextEditor) {
    if (updateTimeout) {
        clearTimeout(updateTimeout);
    }

    updateTimeout = setTimeout(() => {
        if (!editor || editor.document.isClosed) {
            return;
        }
        
        const selections = editor.selections;
        if (selections.length === 0) {
            clearDecorations(editor);
            return;
        }

        // Use the primary selection
        const selection = selections[0];
        const text = editor.document.getText(selection);

        const config = vscode.workspace.getConfiguration('fuzzyHighlight');
        const minLength = config.get<number>('minimumSelectionLength') || 2;

        if (text.length < minLength) {
            clearDecorations(editor);
            return;
        }

        updateHighlighting(editor, text);
    }, 200); // Debounce 200ms
}

function clearDecorations(editor: vscode.TextEditor) {
    if (exactDecorationType) {
        editor.setDecorations(exactDecorationType, []);
    }
    if (partialDecorationType) {
        editor.setDecorations(partialDecorationType, []);
    }
}

function updateHighlighting(editor: vscode.TextEditor, searchText: string) {
    const text = editor.document.getText();
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const ignoreCase = config.get<boolean>('ignoreCase') ?? true;
    
    const exactMatches: vscode.Range[] = [];
    const partialMatches: vscode.Range[] = [];

    // Escape special characters for regex
    const escapedSearchText = searchText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    
    const flags = ignoreCase ? 'gi' : 'g';
    const regex = new RegExp(escapedSearchText, flags);
    
    let match;
    while ((match = regex.exec(text))) {
        // Avoid infinite loops with zero-length matches
        if (match[0].length === 0) {
            regex.lastIndex++;
            continue;
        }

        const startPos = editor.document.positionAt(match.index);
        const endPos = editor.document.positionAt(match.index + match[0].length);
        const range = new vscode.Range(startPos, endPos);
        
        // Check boundaries for "Whole Word" check
        const isWordStart = match.index === 0 || !isWordChar(text[match.index - 1]);
        const isWordEnd = (match.index + match[0].length === text.length) || !isWordChar(text[match.index + match[0].length]);
        
        if (isWordStart && isWordEnd) {
            exactMatches.push(range);
        } else {
            partialMatches.push(range);
        }
    }
    
    if (exactDecorationType) {
        editor.setDecorations(exactDecorationType, exactMatches);
    }
    if (partialDecorationType) {
        editor.setDecorations(partialDecorationType, partialMatches);
    }
}

function triggerUpdateDuplicateLines(editor: vscode.TextEditor) {
    if (duplicateCheckTimeout) {
        clearTimeout(duplicateCheckTimeout);
    }

    duplicateCheckTimeout = setTimeout(() => {
        if (!editor || editor.document.isClosed) {
            return;
        }
        
        // Check for special header
        const document = editor.document;
        if (document.lineCount === 0) return;

        const firstLine = document.lineAt(0).text.trim();
        
        if (firstLine.startsWith('#no-check')) {
            if (duplicateDecorationType) {
                editor.setDecorations(duplicateDecorationType, []);
            }
            return;
        } else if (firstLine.startsWith('#same with list')) {
             updateListModeDecorations(editor);
        } else if (firstLine.startsWith('#check ')) {
             const targetFile = firstLine.substring('#check '.length).trim();
             updateCheckModeDecorations(editor, targetFile);
        } else {
             // Check if this file is named 'reference.txt'
             // If so, it is a target for checking, so we suppress global duplicate checks.
             const filename = path.basename(document.uri.fsPath);
             if (filename.toLowerCase() === 'reference.txt') {
                 if (duplicateDecorationType) {
                    editor.setDecorations(duplicateDecorationType, []);
                 }
                 
                 // Look for other open documents that are checking this file
                 const documents = vscode.workspace.textDocuments;
                 for (const doc of documents) {
                     if (doc === document) continue;
                     if (doc.lineCount === 0) continue;

                     const docFirstLine = doc.lineAt(0).text.trim();
                     if (docFirstLine.startsWith('#check ')) {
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
                 updateGlobalDuplicateDecorations(editor);
             }
        }

    }, 500); // Debounce 500ms
}

const HINT_MARKER = '\u200B';
const INFO_PREFIX = '->';
const documentHintMap = new Map<string, Map<number, string>>();
const documentRawHintMap = new Map<string, Map<number, string>>();

function parseLists(text: string, ignoredStrings: string[]): ListDefinition[] {
    const lists: ListDefinition[] = [];
    const listRegex = /list\s*\((.*?)\)\s*\{/g;
    
    // Remove info lines before parsing to avoid confusion
    const cleanText = text.split('\n')
        .filter(line => !line.includes(HINT_MARKER) && !line.trim().startsWith(INFO_PREFIX.trim()))
        .join('\n');

    let match;
    while ((match = listRegex.exec(cleanText)) !== null) {
        const listName = match[1];
        const startOffset = match.index;
        
        // Find closing brace
        let braceCount = 1;
        let endOffset = startOffset + match[0].length;
        
        while (braceCount > 0 && endOffset < cleanText.length) {
            if (cleanText[endOffset] === '{') braceCount++;
            else if (cleanText[endOffset] === '}') braceCount--;
            endOffset++;
        }

        if (braceCount === 0) {
            // Extract items
            const listContent = cleanText.substring(startOffset + match[0].length, endOffset - 1);
            const items = listContent.split('\n')
                .map(line => {
                     let clean = line;
                     for (const ignored of ignoredStrings) {
                        clean = clean.split(ignored).join('');
                     }
                     clean = clean.replace(/\s/g, '');
                     return { text: line.trim(), cleanText: clean };
                })
                .filter(item => item.cleanText.length > 0);

            lists.push({
                name: listName,
                items: items,
                startLine: -1, 
                endLine: -1
            });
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
        
        // Skip info lines
        if (lineText.includes(HINT_MARKER) || lineText.trim().startsWith(INFO_PREFIX.trim())) continue;

        // Skip header line if it looks like a directive (start with #) in the first line
        if (i === 0 && lineText.trim().startsWith('#')) continue;

        for (const ignored of ignoredStrings) {
            lineText = lineText.split(ignored).join('');
        }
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
                // Track back-reference using refContentMap
                const refLineIndices = refContentMap.get(cleanLineText);
                if(refLineIndices) {
                    for(const refLineIdx of refLineIndices) {
                         if (!refHits.has(refLineIdx)) {
                            refHits.set(refLineIdx, []);
                        }
                        refHits.get(refLineIdx)!.push(i + 1); // 1-based line number
                    }
                }
            }
        }
    }

    return { matches, refHits };
}

async function updateCheckModeDecorations(sourceDocOrEditor: vscode.TextEditor | vscode.TextDocument, targetFilename: string) {
    if (!checkedModeSameDecorationType || !checkedModeLikeDecorationType || !referenceModeBackDecorationType) {
        return;
    }

    try {
        const sourceDoc = 'document' in sourceDocOrEditor ? sourceDocOrEditor.document : sourceDocOrEditor;
        const currentDir = path.dirname(sourceDoc.uri.fsPath);
        const targetPath = path.join(currentDir, targetFilename);

        // Try to find target document (open or on disk)
        let targetContent: string | null = null;
        let targetDoc: vscode.TextDocument | undefined;
        let targetEditor: vscode.TextEditor | undefined;

        // 1. Search in open documents
        targetDoc = vscode.workspace.textDocuments.find(d => {
             const relative = path.relative(targetPath, d.uri.fsPath);
             return relative === '' || relative === '.' || relative.toLowerCase() === '' || relative.toLowerCase() === '.';
        });

        if (targetDoc) {
            targetContent = targetDoc.getText();
            targetEditor = vscode.window.visibleTextEditors.find(e => e.document === targetDoc);
        } else {
            // 2. Read from disk
            if (fs.existsSync(targetPath)) {
                targetContent = fs.readFileSync(targetPath, 'utf-8');
            }
        }

        if (!targetContent) return;
        
        // --- CLEANUP MARKERS (One-time cleanup if switching modes) ---
        // Scan target doc for any lingering marker lines and remove them
        // This ensures "not occupy line number" requirement is met if user had previous version
        if (targetDoc && targetEditor) {
             const markerLines: number[] = [];
             for (let i = 0; i < targetDoc.lineCount; i++) {
                 const lineText = targetDoc.lineAt(i).text;
                 if (lineText.includes(HINT_MARKER) || lineText.trim().startsWith(INFO_PREFIX.trim())) {
                     markerLines.push(i);
                 }
             }
             
             if (markerLines.length > 0) {
                 await targetEditor.edit(editBuilder => {
                     // Delete in reverse order
                     for (let i = markerLines.length - 1; i >= 0; i--) {
                         const range = targetDoc!.lineAt(markerLines[i]).rangeIncludingLineBreak;
                         editBuilder.delete(range);
                     }
                 });
                 // Refresh content after delete
                 targetContent = targetDoc.getText();
             }
        }

        // --- PREPARE DATA ---
        // Parse source doc lists
        const config = vscode.workspace.getConfiguration('fuzzyHighlight');
        const ignoredStrings = config.get<string[]>('ignoredStrings') || [];
        const hintPosition = config.get<string>('hintPosition') || 'nextLine';
        const sourceLists = parseLists(sourceDoc.getText(), ignoredStrings);
        
        // Map target content for back-ref
        // We need to map clean text of target lines to their line numbers
        const targetLines = targetContent.split(/\r?\n/);
        const refContentMap = new Map<string, number[]>();
        
        for(let i=0; i<targetLines.length; i++) {
            const line = targetLines[i];
            // Skip info lines (should be gone, but just in case)
            if (line.includes(HINT_MARKER) || line.trim().startsWith(INFO_PREFIX.trim())) continue;
            
            let clean = line;
            for (const ignored of ignoredStrings) {
                clean = clean.split(ignored).join('');
            }
            clean = clean.replace(/\s/g, '');
            if (clean) {
                if (!refContentMap.has(clean)) {
                    refContentMap.set(clean, []);
                }
                refContentMap.get(clean)!.push(i);
            }
        }

        // Analyze matches
        // Note: analyzeText expects source lines, lists, etc.
        // We are checking TARGET against SOURCE LISTS.
        // So sourceLines = targetLines (the ones we are checking)
        const { matches } = analyzeText(targetLines, sourceLists, ignoredStrings, refContentMap);

        // Store hints for Smart Copy
        const currentHints = new Map<number, string>();
        documentHintMap.set(targetDoc ? targetDoc.uri.toString() : 'disk:' + targetPath, currentHints);

        // Store raw hints for Copy Hint command
        const currentRawHints = new Map<number, string>();
        documentRawHintMap.set(targetDoc ? targetDoc.uri.toString() : 'disk:' + targetPath, currentRawHints);

        const finalSameDecorations: vscode.DecorationOptions[] = [];
        const finalLikeDecorations: vscode.DecorationOptions[] = [];

        // Generate Decorations
        matches.forEach((match, lineIndex) => {
            const lineText = targetLines[lineIndex];
            const hintText = match.itemText;
            
            const decoText = match.type === 'same' 
                   ? `${INFO_PREFIX}same ${match.listName}:${hintText}`
                   : `${INFO_PREFIX}like(${Math.round(match.similarity)}%) ${match.listName}:${hintText}`;

            // Store formatted hint (Source Line -> Hint)
            currentHints.set(lineIndex, decoText);

            // Store raw hint (Source Line -> Raw Item Text)
            currentRawHints.set(lineIndex, hintText);
            
            let decoRenderOptions: vscode.DecorationInstanceRenderOptions;

            if (hintPosition === 'nextLine') {
                // Use CodeLens for visual display (attached to next line)
                // This creates a virtual line effect without occupying a line number
                // Only use decoration for the very last line if we can't attach CodeLens below it
                
                // Note: CodeLens on line N appears ABOVE line N.
                // To appear below line I, we put it on line I+1.
                // If I is the last line, there is no I+1.
                
                const isLastLine = lineIndex >= (targetDoc ? targetDoc.lineCount - 1 : targetLines.length - 1);
                
                if (!isLastLine) {
                    return; // Skip decoration, let CodeLens handle it
                }

                // Fallback for last line: Use Block Decoration
                decoRenderOptions = {
                    after: {
                        contentText: decoText,
                        color: new vscode.ThemeColor('editorCodeLens.foreground'),
                        fontStyle: 'italic',
                        textDecoration: 'none; display: block; opacity: 0.8; margin-top: 2px;'
                    }
                };
            } else {
                // Right mode
                 decoRenderOptions = {
                    after: {
                        contentText: '   ' + decoText,
                        color: new vscode.ThemeColor('editorCodeLens.foreground'),
                        fontStyle: 'italic'
                    }
                };
            }

            const decoRange = new vscode.Range(lineIndex, lineText.length, lineIndex, lineText.length);
            
            if (match.type === 'same') {
                finalSameDecorations.push({ range: decoRange, renderOptions: decoRenderOptions });
            } else {
                finalLikeDecorations.push({ range: decoRange, renderOptions: decoRenderOptions });
            }
        });

        // Apply decorations if editor is open
        if (targetEditor) {
            targetEditor.setDecorations(checkedModeSameDecorationType, finalSameDecorations);
            targetEditor.setDecorations(checkedModeLikeDecorationType, finalLikeDecorations);
        }

        // Refresh CodeLenses
        if (hintPosition === 'nextLine') {
            globalCodeLensProvider?.refresh();
        }

    } catch (error) {
        console.error('Error updating check mode decorations:', error);
    }
}

function updateGlobalDuplicateDecorations(editor: vscode.TextEditor) {
    if (!duplicateDecorationType) {
        return;
    }

    // Clear list mode decorations to avoid conflicts
    editor.setDecorations(listModeSameDecorationType, []);
    editor.setDecorations(listModeLikeDecorationType, []);

    const document = editor.document;
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const ignoredStrings = config.get<string[]>('ignoredStrings') || [];

    const lineContentMap = new Map<string, number[]>();
    const decorations: vscode.DecorationOptions[] = [];

    // First pass: collect line contents and their line numbers
    for (let i = 0; i < document.lineCount; i++) {
        const line = document.lineAt(i);
        let text = line.text;

        // Remove ignored strings
        for (const ignored of ignoredStrings) {
            text = text.split(ignored).join('');
        }

        // Ignore all whitespace for duplicate detection
        text = text.replace(/\s/g, ''); 
        
        // Skip lines that are empty after removing whitespace
        if (!text) {
            continue;
        }

        if (!lineContentMap.has(text)) {
            lineContentMap.set(text, []);
        }
        lineContentMap.get(text)!.push(i);
    }

    // Second pass: create decorations for duplicate lines
    for (const [text, lineNumbers] of lineContentMap) {
        if (lineNumbers.length > 1) {
            const sameLinesStr = lineNumbers.map(n => `"${n + 1}"`).join(',');
            const contentText = `same${sameLinesStr}`;

            for (const lineNum of lineNumbers) {
                const range = document.lineAt(lineNum).range;
                const decoration: vscode.DecorationOptions = {
                    range: range,
                    renderOptions: {
                        after: {
                            contentText: contentText,
                        }
                    }
                };
                decorations.push(decoration);
            }
        }
    }

    editor.setDecorations(duplicateDecorationType, decorations);
}

function updateListModeDecorations(editor: vscode.TextEditor) {
    if (!listModeSameDecorationType || !listModeLikeDecorationType) {
        return;
    }

    // Clear global duplicate decorations
    editor.setDecorations(duplicateDecorationType, []);

    const document = editor.document;
    const config = vscode.workspace.getConfiguration('fuzzyHighlight');
    const ignoredStrings = config.get<string[]>('ignoredStrings') || [];

    // Parse Lists
    const lists: ListDefinition[] = [];
    const listRegex = /list\s*\((.*?)\)\s*\{/g;
    const text = document.getText();
    
    // Find all list definitions
    let match;
    while ((match = listRegex.exec(text)) !== null) {
        const listName = match[1];
        const startOffset = match.index;
        const startPos = document.positionAt(startOffset);
        
        // Find closing brace
        let braceCount = 1;
        let endOffset = startOffset + match[0].length;
        
        while (braceCount > 0 && endOffset < text.length) {
            if (text[endOffset] === '{') braceCount++;
            else if (text[endOffset] === '}') braceCount--;
            endOffset++;
        }

        if (braceCount === 0) {
            const endPos = document.positionAt(endOffset);
            
            // Extract items
            const listContent = text.substring(startOffset + match[0].length, endOffset - 1);
            const items = listContent.split('\n')
                .map(line => {
                     // Clean list items as well? Assuming yes for consistency
                     let clean = line;
                     for (const ignored of ignoredStrings) {
                        clean = clean.split(ignored).join('');
                     }
                     clean = clean.replace(/\s/g, '');
                     return { text: line.trim(), cleanText: clean };
                })
                .filter(item => item.cleanText.length > 0);

            lists.push({
                name: listName,
                items: items,
                startLine: startPos.line,
                endLine: endPos.line
            });
        }
    }

    const sameDecorations: vscode.DecorationOptions[] = [];
    const likeDecorations: vscode.DecorationOptions[] = [];

    // Iterate through lines
    for (let i = 0; i < document.lineCount; i++) {
        // Skip header
        if (i === 0) continue;

        // Skip lines inside any list definition
        const insideList = lists.some(l => i >= l.startLine && i <= l.endLine);
        if (insideList) continue;

        const line = document.lineAt(i);
        let lineText = line.text;
        
        // Clean line text
        for (const ignored of ignoredStrings) {
            lineText = lineText.split(ignored).join('');
        }
        const cleanLineText = lineText.replace(/\s/g, '');
        
        if (!cleanLineText) continue;

        // Compare with list items
        let bestMatch: { listName: string, itemText: string, similarity: number, type: 'same' | 'like' } | null = null;

        for (const list of lists) {
            for (const item of list.items) {
                if (cleanLineText === item.cleanText) {
                    // Exact match
                    bestMatch = { listName: list.name, itemText: item.text, similarity: 100, type: 'same' };
                    break; 
                } else {
                    // Similarity check
                    // Use clean text for similarity? Or raw? 
                    // Usually similarity is better on raw-ish text but without ignored chars.
                    // Let's use cleanText for now as "same" uses cleanText.
                    const sim = calculateSimilarity(cleanLineText, item.cleanText);
                    // Show match with highest similarity regardless of threshold
                    if (!bestMatch || sim > bestMatch.similarity) {
                        bestMatch = { listName: list.name, itemText: item.text, similarity: sim, type: 'like' };
                    }
                }
            }
            if (bestMatch && bestMatch.type === 'same') break;
        }

        if (bestMatch) {
            const range = line.range;
            if (bestMatch.type === 'same') {
                sameDecorations.push({
                    range: range,
                    renderOptions: {
                        after: {
                            contentText: `same ${bestMatch.listName}:${bestMatch.itemText}`
                        }
                    }
                });
            } else {
                 likeDecorations.push({
                    range: range,
                    renderOptions: {
                        after: {
                            contentText: `like(${Math.round(bestMatch.similarity)}%) ${bestMatch.listName}:${bestMatch.itemText}`
                        }
                    }
                });
            }
        }
    }

    editor.setDecorations(listModeSameDecorationType, sameDecorations);
    editor.setDecorations(listModeLikeDecorationType, likeDecorations);
}

function calculateSimilarity(s1: string, s2: string): number {
    const longer = s1.length > s2.length ? s1 : s2;
    const shorter = s1.length > s2.length ? s2 : s1;
    const longerLength = longer.length;
    if (longerLength === 0) {
        return 100;
    }
    const dist = levenshtein(longer, shorter);
    return (longerLength - dist) / longerLength * 100;
}

function levenshtein(a: string, b: string): number {
    const matrix = [];

    // Increment along the first column of each row
    let i;
    for (i = 0; i <= b.length; i++) {
        matrix[i] = [i];
    }

    // Increment each column in the first row
    let j;
    for (j = 0; j <= a.length; j++) {
        matrix[0][j] = j;
    }

    // Fill in the rest of the matrix
    for (i = 1; i <= b.length; i++) {
        for (j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, // substitution
                    Math.min(matrix[i][j - 1] + 1, // insertion
                        matrix[i - 1][j] + 1)); // deletion
            }
        }
    }

    return matrix[b.length][a.length];
}


function isWordChar(char: string): boolean {
    // Simple word char check: alphanumeric or underscore
    // Can be improved based on language, but this covers most cases
    return /[\w\d_]/.test(char);
}

export function deactivate() {}
