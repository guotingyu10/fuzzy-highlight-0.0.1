import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';

interface SynclistItem {
    isContent: boolean;
    text: string; // Full line text
    content?: string; // Content after // for content lines
}

interface SynclistBlock {
    name: string;
    headerLine: number;
    endLine: number;
    items: SynclistItem[];
}

export class SynclistManager {
    private headerDecorationType: vscode.TextEditorDecorationType;
    private redSlashDecorationType: vscode.TextEditorDecorationType;
    private isSyncing = false;

    constructor(context: vscode.ExtensionContext) {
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

        context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(this.onDidSaveTextDocument, this));
        context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(editor => {
            if (editor) this.updateDecorations(editor);
        }));
        context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(e => {
            if (vscode.window.activeTextEditor && e.document === vscode.window.activeTextEditor.document) {
                this.updateDecorations(vscode.window.activeTextEditor);
            }
        }));

        if (vscode.window.activeTextEditor) {
            this.updateDecorations(vscode.window.activeTextEditor);
        }
    }

    private async onDidSaveTextDocument(doc: vscode.TextDocument) {
        if (this.isSyncing) return;
        // Basic check to avoid processing unrelated files
        if (doc.uri.scheme !== 'file') return;

        const synclists = this.parseSynclists(doc.getText());
        if (synclists.length === 0) return;

        this.isSyncing = true;
        try {
            await this.syncFiles(doc, synclists);
        } catch (e) {
            console.error('Synclist sync error:', e);
        } finally {
            this.isSyncing = false;
            // Update decorations to reflect new counts if needed
            if (vscode.window.activeTextEditor && vscode.window.activeTextEditor.document === doc) {
                this.updateDecorations(vscode.window.activeTextEditor);
            }
        }
    }

    private parseSynclists(text: string): SynclistBlock[] {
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
                            content: line.substring(2) // Content after //
                        });
                    } else {
                        items.push({
                            isContent: false,
                            text: lines[i]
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
