import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

interface SynclistItem {
    isContent: boolean;
    text: string; // Full line text
    content?: string; // Content after // for content lines
    line: number; // Line number in the file
}

interface SynclistBlock {
    name: string;
    headerLine: number;
    endLine: number;
    items: SynclistItem[];
}

export type SynclistMode = 'strict' | 'bidirectional';

export class SynclistManager {
    private headerDecorationType: vscode.TextEditorDecorationType;
    private redSlashDecorationType: vscode.TextEditorDecorationType;
    private isSyncing = false;
    private mode: SynclistMode = 'strict';
    public static readonly JUMP_HISTORY_KEY = 'synclistJumpHistory';
    private masterFileCache = new Map<string, string>();

    constructor(context: vscode.ExtensionContext) {
        // Initialize mode from configuration
        const config = vscode.workspace.getConfiguration('fuzzyHighlight');
        this.mode = config.get<SynclistMode>('synclistMode', 'strict');

        this.headerDecorationType = vscode.window.createTextEditorDecorationType({
            after: {
                color: new vscode.ThemeColor('editorCodeLens.foreground'),
                margin: '0 0 0 10px'
            }
        });

        this.redSlashDecorationType = vscode.window.createTextEditorDecorationType({
            color: 'red',
            rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
        });

        context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(doc => {
            this.ensureStrictConsistency(doc);
        }));

        context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(this.onDidSaveTextDocument, this));
        context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
            if (editor) this.updateDecorations(editor);
        }));
        context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => {
            if (vscode.window.activeTextEditor && e.document === vscode.window.activeTextEditor.document) {
                this.updateDecorations(vscode.window.activeTextEditor);
                // In strict mode, if slave file is edited, we might need to revert/overwrite
                // But doing it on every keystroke is aggressive and expensive.
                // However, requirement says "immediately overwrite".
                // We'll use a debounce or check if we should enforce.
                // For now, let's trigger consistency check if it's a slave file in strict mode.
                if (this.mode === 'strict' && !this.isMasterFile(e.document) && !this.isSyncing) {
                     // We can't await here easily.
                     // Debounce this?
                     this.debouncedConsistencyCheck(e.document);
                }
            }
        }));

        if (vscode.window.activeTextEditor) {
            this.updateDecorations(vscode.window.activeTextEditor);
        }
    }

    public setMode(mode: SynclistMode) {
        this.mode = mode;
        vscode.workspace.getConfiguration('fuzzyHighlight').update('synclistMode', mode, vscode.ConfigurationTarget.Global);
        vscode.window.showInformationMessage(`Synclist mode set to: ${mode}`);
    }

    public getMode(): SynclistMode {
        return this.mode;
    }

    private debounceTimer: NodeJS.Timeout | undefined;

    private debouncedConsistencyCheck(doc: vscode.TextDocument) {
        if (this.debounceTimer) clearTimeout(this.debounceTimer);
        this.debounceTimer = setTimeout(() => {
            this.ensureStrictConsistency(doc);
        }, 500); // 500ms delay
    }

    public async findMasterFile(dir: string): Promise<string | undefined> {
        // Check cache first
        if (this.masterFileCache.has(dir)) {
            const cachedPath = this.masterFileCache.get(dir)!;
            try {
                await fs.promises.access(cachedPath);
                return cachedPath;
            } catch {
                this.masterFileCache.delete(dir);
            }
        }

        try {
            const files = await fs.promises.readdir(dir);
            for (const file of files) {
                const filePath = path.join(dir, file);
                try {
                    const stat = await fs.promises.stat(filePath);
                    if (!stat.isFile()) continue;
                    
                    const fd = await fs.promises.open(filePath, 'r');
                    const buffer = Buffer.alloc(100);
                    const { bytesRead } = await fd.read(buffer, 0, 100, 0);
                    await fd.close();
                    
                    if (bytesRead > 0) {
                        const firstLine = buffer.toString('utf8').split(/\r?\n/)[0].trim();
                        if (firstLine.startsWith('#check degree of inclusion ')) {
                            this.masterFileCache.set(dir, filePath);
                            return filePath;
                        }
                    }
                } catch {}
            }
        } catch (e) {
            console.error('Error finding master file:', e);
        }
        return undefined;
    }

    private async ensureStrictConsistency(doc: vscode.TextDocument) {
        if (this.isSyncing) return;
        if (this.mode !== 'strict') return;
        if (doc.uri.scheme !== 'file') return;
        if (this.isMasterFile(doc)) return;

        // Check if this file has any synclists
        const slaveBlocks = this.parseSynclists(doc.getText());
        if (slaveBlocks.length === 0) return;

        // Find master file
        const dir = path.dirname(doc.uri.fsPath);
        const masterPath = await this.findMasterFile(dir);

        if (!masterPath) return;

        try {
            const masterContent = await fs.promises.readFile(masterPath, 'utf-8');
            const masterBlocks = this.parseSynclists(masterContent);
            const validMasterBlocks = masterBlocks.filter(b => b.name);
            
            // Check if any slave block needs update
            // We can just run processSync. It will return original content if no changes needed.
            // But processSync expects targetBlocks and sourceBlocks.
            // Here target is slave (doc), source is master.
            
            // Filter slave blocks that match master blocks
            const relevantSlaveBlocks = slaveBlocks.filter(sb => validMasterBlocks.some(mb => mb.name === sb.name));
            if (relevantSlaveBlocks.length === 0) return;

            const currentContent = doc.getText();
            const newContent = this.processSync(currentContent, relevantSlaveBlocks, validMasterBlocks);

            if (newContent !== currentContent) {
                this.isSyncing = true;
                const fullRange = new vscode.Range(
                    doc.positionAt(0),
                    doc.positionAt(currentContent.length)
                );
                
                const edit = new vscode.WorkspaceEdit();
                edit.replace(doc.uri, fullRange, newContent);
                await vscode.workspace.applyEdit(edit);
                
                // Save it? Requirement says "overwrite".
                // If we applyEdit, it's in dirty state.
                // If we want to enforce it on disk, we should save.
                // But user might be typing. Saving might disrupt?
                // "Immediately overwrite" usually means the file content should change.
                // Let's save it to be "Strict".
                await doc.save();
                
                vscode.window.showInformationMessage(`Strict Mode: Synclists in "${path.basename(doc.fileName)}" have been synced with Master.`);
            }
        } catch (e) {
            console.error('Consistency check error:', e);
        } finally {
            this.isSyncing = false;
        }
    }

    private isMasterFile(doc: vscode.TextDocument): boolean {
        if (doc.lineCount === 0) return false;
        const firstLine = doc.lineAt(0).text.trim();
        return firstLine.startsWith('#check degree of inclusion ');
    }

    private checkReadOnlyEdit(e: vscode.TextDocumentChangeEvent) {
        if (this.isSyncing) return;
        if (this.mode === 'bidirectional') return; // Allow editing in bidirectional mode
        
        if (this.isMasterFile(e.document)) return;
        
        // Check if any change touches a synclist content line
        const blocks = this.parseSynclists(e.document.getText());
        if (blocks.length === 0) return;

        // Note: checking strictly against old content is hard without caching old state.
        // We will just warn if they are typing inside a synclist block.
        // A better heuristic: if the change range intersects with any synclist block.
        
        for (const change of e.contentChanges) {
            const range = change.range;
            for (const block of blocks) {
                if (range.start.line >= block.headerLine && range.end.line <= block.endLine) {
                    // Check if they are editing a content line (starts with //)
                    // or if they are adding a new line that looks like content?
                    // The requirement says "不可编辑" (not editable).
                    // We'll show a warning message.
                    vscode.window.showWarningMessage(`Warning: Synclist "${block.name}" is managed by the master file. Your changes will be overwritten.`);
                    return; // Warn once per edit
                }
            }
        }
    }

    private async onDidSaveTextDocument(doc: vscode.TextDocument) {
        if (this.isSyncing) return;
        if (doc.uri.scheme !== 'file') return;

        // In strict mode, only sync FROM master file
        if (this.mode === 'strict' && !this.isMasterFile(doc)) return;

        const synclists = this.parseSynclists(doc.getText());
        if (synclists.length === 0) return;

        this.isSyncing = true;
        try {
            await this.syncFiles(doc, synclists);
        } catch (e) {
            console.error('Synclist sync error:', e);
        } finally {
            this.isSyncing = false;
            if (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document === doc) {
                this.updateDecorations(vscode.window.activeTextEditor);
            }
        }
    }

    public parseSynclists(text: string): SynclistBlock[] {
        const lines = text.split(/\r?\n/);
        const blocks: SynclistBlock[] = [];
        
        let currentBlock: Partial<SynclistBlock> | null = null;
        let items: SynclistItem[] = [];

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i].trim();
            
            if (currentBlock) {
                if (line === '//}' || line.startsWith('//}')) {
                    currentBlock.endLine = i;
                    currentBlock.items = items;
                    blocks.push(currentBlock as SynclistBlock);
                    currentBlock = null;
                    items = [];
                } else {
                    if (line.startsWith('//')) {
                        items.push({
                            isContent: true,
                            text: lines[i],
                            content: line.substring(2), // Content after //
                            line: i
                        });
                    } else {
                        items.push({
                            isContent: false,
                            text: lines[i],
                            line: i
                        });
                    }
                }
            } else {
                const match = line.match(/^\/\/synclist\((.*?)\)\{/);
                if (match) {
                    currentBlock = {
                        name: match[1],
                        headerLine: i,
                    };
                    items = [];
                }
            }
        }
        return blocks;
    }

    private async syncFiles(sourceDoc: vscode.TextDocument, sourceBlocks: SynclistBlock[]) {
        const dir = path.dirname(sourceDoc.uri.fsPath);
        
        // Filter source blocks to only valid ones
        const validSourceBlocks = sourceBlocks.filter(b => b.name);
        if (validSourceBlocks.length === 0) return;

        const files = await fs.promises.readdir(dir);
        
        for (const file of files) {
            const filePath = path.join(dir, file);
            if (filePath.toLowerCase() === sourceDoc.uri.fsPath.toLowerCase()) continue;
            
            // Check if file is valid for sync (skip directories, binary, etc.)
            // We only check files that look like text.
            try {
                const stat = await fs.promises.stat(filePath);
                if (!stat.isFile()) continue;
                
                // Read content
                const content = await fs.promises.readFile(filePath, 'utf-8');
                
                // Check if this file has any matching synclists
                // We parse it first
                const targetBlocks = this.parseSynclists(content);
                const blocksToUpdate = targetBlocks.filter(tb => validSourceBlocks.some(sb => sb.name === tb.name));
                
                if (blocksToUpdate.length === 0) continue;

                // Perform update
                const newContent = this.processSync(content, targetBlocks, validSourceBlocks);
                
                if (newContent !== content) {
                    await fs.promises.writeFile(filePath, newContent, 'utf-8');
                }
            } catch (e) {
                console.error(`Error processing file ${file}:`, e);
            }
        }
    }

    private processSync(targetContent: string, targetBlocks: SynclistBlock[], sourceBlocks: SynclistBlock[]): string {
        const lines = targetContent.split(/\r?\n/);
        // We need to determine the EOL used in the file
        const eol = targetContent.includes('\r\n') ? '\r\n' : '\n';
        
        // We reconstruct the file from top to bottom.
        // We iterate through lines. If we hit a synclist block, we generate its new content.
        // Otherwise we keep the line.
        
        let result: string[] = [];
        let lineIdx = 0;
        
        // Sort target blocks by line number to process sequentially
        targetBlocks.sort((a, b) => a.headerLine - b.headerLine);
        
        for (const block of targetBlocks) {
            // Add lines before this block
            while (lineIdx < block.headerLine) {
                result.push(lines[lineIdx]);
                lineIdx++;
            }
            
            // Now we are at block header.
            const sourceBlock = sourceBlocks.find(sb => sb.name === block.name);
            
            if (sourceBlock) {
                // Generate new block content
                // Header
                result.push(lines[block.headerLine]);
                
                // Merge content
                const mergedItems = this.mergeItems(block.items, sourceBlock.items);
                
                for (const item of mergedItems) {
                    result.push(item);
                }
                
                // Footer
                result.push(lines[block.endLine]);
            } else {
                // No match in source, keep original
                for (let i = block.headerLine; i <= block.endLine; i++) {
                    result.push(lines[i]);
                }
            }
            
            lineIdx = block.endLine + 1;
        }
        
        // Add remaining lines
        while (lineIdx < lines.length) {
            result.push(lines[lineIdx]);
            lineIdx++;
        }
        
        return result.join(eol);
    }

    private mergeItems(targetItems: SynclistItem[], sourceItems: SynclistItem[]): string[] {
        // Target items: split into chunks based on content lines
        // Structure: [HeaderOthers], [ContentLine1, Others1], [ContentLine2, Others2]...
        
        interface Chunk {
            contentLine: string | null; // The full text of the content line
            contentVal: string | null; // The content value (after //) for matching
            others: string[];
        }
        
        const chunks: Chunk[] = [];
        let currentChunk: Chunk = { contentLine: null, contentVal: null, others: [] };
        
        for (const item of targetItems) {
            if (item.isContent) {
                chunks.push(currentChunk);
                currentChunk = { 
                    contentLine: item.text, 
                    contentVal: item.content || '',
                    others: [] 
                };
            } else {
                currentChunk.others.push(item.text);
            }
        }
        chunks.push(currentChunk);
        
        // Source content lines (we only care about the content lines)
        const sourceContentItems = sourceItems.filter(i => i.isContent);
        
        const result: string[] = [];
        
        // Add the first chunk (Header others)
        // Wait, chunks[0] contains items BEFORE the first content line.
        result.push(...chunks[0].others);
        
        let targetIdx = 1; // Start checking from the first actual content chunk
        
        for (const sourceItem of sourceContentItems) {
            const sourceVal = sourceItem.content || '';
            
            // Look ahead in target chunks
            let matchIdx = -1;
            for (let i = targetIdx; i < chunks.length; i++) {
                // Compare content values
                // We should trim? Requirement doesn't specify, but safer to match exact content or trimmed?
                // "教师是课程的建设者和开发者"
                if (chunks[i].contentVal === sourceVal) {
                    matchIdx = i;
                    break;
                }
            }
            
            if (matchIdx !== -1) {
                // Found match.
                // 1. Emit "deleted" chunks' others
                for (let k = targetIdx; k < matchIdx; k++) {
                    result.push(...chunks[k].others);
                }
                
                // 2. Emit matched line (use Source's version to enforce sync? Or Target's? 
                // Requirement: "保持内容行的同步". Source is master. Use Source's text.)
                result.push(sourceItem.text);
                
                // 3. Emit matched chunk's others
                result.push(...chunks[matchIdx].others);
                
                targetIdx = matchIdx + 1;
            } else {
                // New line
                result.push(sourceItem.text);
            }
        }
        
        // Emit remaining target others (orphaned from deleted lines at the end)
        for (let k = targetIdx; k < chunks.length; k++) {
            result.push(...chunks[k].others);
        }
        
        return result;
    }

    private async updateDecorations(editor: vscode.TextEditor) {
        const text = editor.document.getText();
        const blocks = this.parseSynclists(text);
        
        if (blocks.length === 0) {
            editor.setDecorations(this.headerDecorationType, []);
            editor.setDecorations(this.redSlashDecorationType, []);
            return;
        }

        // Get counts for all files in directory
        const dir = path.dirname(editor.document.uri.fsPath);
        const counts = await this.getSynclistCounts(dir);
        
        const headerDecorations: vscode.DecorationOptions[] = [];
        const redSlashDecorations: vscode.DecorationOptions[] = [];

        for (const block of blocks) {
            // Header decoration
            // Display: name(content_count);(total_count)
            const contentCount = block.items.filter(i => i.isContent).length;
            const totalCount = counts.get(block.name) || 0;
            
            const headerLine = editor.document.lineAt(block.headerLine);
            headerDecorations.push({
                range: headerLine.range,
                renderOptions: {
                    after: {
                        contentText: ` ${block.name}(${contentCount});${totalCount}`
                    }
                }
            });

            // Red slash decorations
            for (let i = block.headerLine + 1; i < block.endLine; i++) {
                const line = editor.document.lineAt(i);
                const trimmed = line.text.trim();
                if (trimmed.startsWith('//') && !trimmed.startsWith('//}')) {
                    // Find the position of //
                    const startIdx = line.text.indexOf('//');
                    if (startIdx !== -1) {
                        redSlashDecorations.push({
                            range: new vscode.Range(i, startIdx, i, startIdx + 2)
                        });
                    }
                }
            }
        }

        editor.setDecorations(this.headerDecorationType, headerDecorations);
        editor.setDecorations(this.redSlashDecorationType, redSlashDecorations);
    }

    private async getSynclistCounts(dir: string): Promise<Map<string, number>> {
        const counts = new Map<string, number>();
        try {
            const files = await fs.promises.readdir(dir);
            for (const file of files) {
                const filePath = path.join(dir, file);
                try {
                    const stat = await fs.promises.stat(filePath);
                    if (!stat.isFile()) continue;
                    
                    const content = await fs.promises.readFile(filePath, 'utf-8');
                    const blocks = this.parseSynclists(content);
                    
                    for (const block of blocks) {
                        const current = counts.get(block.name) || 0;
                        counts.set(block.name, current + 1);
                    }
                } catch {
                    // Ignore errors reading individual files
                }
            }
        } catch (e) {
            console.error('Error getting counts:', e);
        }
        return counts;
    }
}
