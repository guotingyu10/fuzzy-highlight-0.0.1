已修改相似度提示逻辑：
1. 移除 50% 的相似度阈值限制。
2. 现在任何相似度都会在行尾提示，并显示最相似的列表项。
3. 提示格式：like(相似度%) 列表名:列表内容

插件已重新打包：
D:\a01\!!!\vscode-search-plugin\fuzzy-highlight-0.0.1.vsix

添加分析来源功能
在文本文件首行添加
#reference 001.txt
就会将此文件与同路径下的001.txt进行参考;只与1个文本文件对比;
若其他文件也有#reference 001.txt
则与正在编辑的首行添加#reference 001.txt进行对比
001.txt中可以添加
list(列表1){
    列表内容1
    列表内容2
}
分析此文本文件中的
每一行与001.txt中的那个list中的某一条 same 或 like
在此文本文件的下一行显示;
same 列表1:列表内容1
或
like(百分比%)列表1:列表内容2
在001.txt中每一行后边显示首行添加#reference 001.txt
same(001.txt内容相同的行号),(001.txt内容相同的行号2)

添加功能:
在某一个文本文件首行添加
#check degree of inclusion reference.txt 
则计算同目录下reference.txt中的每行与此文本文件中的各list的行的包含度;
算出包含度最高的list中的某一行;
找出list中包含度最高的一条内容(如果包含度一样,则展示内容多的list的一行);
提示位置不变,提示改为
->include(n%)某个list:某个list中的某一行

词汇包含度计算方法和词汇标记功能:
如有list内容
list(教师职业道德.三的行为体现了关爱学生){
0.的行为违背了关爱学生的要求。
1.关爱学生要求教师做到关心爱护全体学生，平等公正对待学生，对学生严慈相济，关心学生健康。
2.关爱学生要求教师关心爱护全体学生，尊重学生人格，平等公正对待学生；不讽刺、挖苦、歧视学生，不体罚或变相体罚学生。
}
调用目录下的vscode-pkuseg-python
将list中每行拆分成词汇用淡蓝色背景标注
和reference内容:5.的行为体现了关爱学生。关爱学生要求教师关心爱护全体学生，平等公正对待学生，对学生严慈相济，做学生良师益友。
一、 预处理：去掉设置忽略的字符,用vscode-pkuseg-python拆分文本为最小语义单元
用颜色区分词汇是否被list中的词汇包含包含用淡蓝色背景表示,没有包含用淡红色背景表示;
将reference.txt中每一行的内容的拆分后的词与lsit中每行拆分后的词对比;
有多少词被包含/全部词=包含度;


添加功能:
在reference.txt中在某行时按下alt+enter可以跳转到list中包含度最高的的行,在次按下alt+enter可以跳转回来;

使用ctrl+pageup从#check degree of inclusion reference.txt 切换到reference.txt的效果几乎没有延迟;但从reference.txt切换到#check degree of inclusion reference.txt需要时间加载分词效果;使用ctrl+pageup切换到reference.txt的逻辑实现在reference.txt alt+enter切换到#check degree of inclusion reference.txt实现几乎没有分词加载延迟的效果

在每一行下面的提示信息按下enter键会被带到下一行再回到原来的位置;将提示信息与每行绑定,确保不会因为enter键改变位置;在只有换行符或空格的行的下面不提示信息,确保在有提示信息的行不会因为enter键将提示信息带到enter创建的行;


修改提示信息加载逻辑;先在每一个有内容的行(只有换行符号空格或忽略的符号为没有内容的行)的下面创建一个空间;用于展示提示信息;再在有内容行的下面加载分词效果,和提示信息;


修改include(n%)包含度的计算方法;

将单个分词的此权重设为0;(灰色词)

2个字及以上的分词,有几个字权重设为几;最小权重2

蓝色词:reference.txt中可以在list找到的长度2及以上的词 红色词:reference.txt中不可以在list找到的长度2及以上的词

每行包含度=蓝色词的权重总和/蓝色词的权重总和+红色词的权重总和
