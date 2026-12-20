### 简体中文 | [English](docs/README.en.md)

---

# Kasaneri

[kndroid](https://github.com/rikanipah/kndroid) · [使用手册(Markdown)](docs/manual/README.md) · [使用手册(HTML)](https://rikanipah.github.io/kasaneri/manual/)

# 注意

> **这是向 AI 许愿而来的 vibe coding 作品，是实现本人一些想法的实验性尝试。**
>
> 应用面向的需求**高度个性化**，且目前仍需要在本人长期使用中测试和优化，虽然有安装包，但仅仅作为想法如何实现的参考，**没有考虑**其他用户的使用和体验！！
>
> Release 中的 Assets 即为本人近期使用的版本，仅作参考！！暂且可用但谈不上稳定，也谈不上可维护！！
>
> 发布此项目目前**仅仅**为了提供一些想法和功能实现的参考，同时便于记录留存。并且仍需要本人在长时间中使用中调整和优化，由于本人并没有软工经验与理论底子，也就是说该项目存在**很多的 BUG**！！

## 这是什么

Kasaneri 是一个以 [FSRS 记忆算法](https://github.com/open-spaced-repetition/free-spaced-repetition-scheduler)为**基础**，以 [SuperMemo](https://supermemo.guru/wiki/SuperMemo_Guru)、[Anki](https://apps.ankiweb.net)等项目作为**借鉴参考**的桌面学习工具。
尝试为**记忆卡片**的**制作**与**处理**探索更便利、更高效的方法，希望为**知识体系**提供更个性化、更舒适的**管理**。

推荐阅读：
[SuperMemo China|帮助文档|渐进学习](https://www.yuque.com/supermemo/wiki/incremental_learning)
[间隔重复记忆算法：e 天内，从入门到入土。](https://zhuanlan.zhihu.com/p/556020884)

**使用说明**详见 [使用手册(Markdown)](docs/manual/README.md) · [使用手册(HTML)](https://rikanipah.github.io/kasaneri/manual/)。

本项目**代码结构**见 [CODE.md](docs/development/CODE.md)， **MIT 许可证**全文见仓库根目录的 [LICENSE](LICENSE)，另见 [**开发测试**](docs/testing/TESTS.md)和[**性能测试**](docs/testing/PERFORMANCE.md)。

## 为什么做这个
以下均为个人在使用时的感受，并不代表软件的使用的确如此！！！

1. 本人在 Anki 复习的过程中，经常会出现卡片被暂停之后，很多时候没有动力回头处理，导致暂停卡越堆越多，越堆越不想碰……本人希望可以设置一种机制，让有问题的检测卡能够不断被反复推送，要求主动处理，对检测卡进行修改、优化。

2. 在 Anki 中理解和复习往往是很碎片的，很难去有心情去联系问答卡片的相关知识点。对于一些制作得不好的卡片，总觉得对卡片内容进行修改是很麻烦的事情，也就导致本人得过且过地复习卡片，不会有进一步的理解。

3. 某些卡片必须先有前置记忆基础才能够理解与记忆。比如（卡片 A）范特霍夫等压方程式

   $\displaystyle \left( \dfrac{\partial \ln K^\ominus(T)}{\partial T} \right)_p = \dfrac{\Delta_r H^\ominus}{RT^2}$

   既需要熟悉化学上 $K^{\ominus}(T),\ R,\ \Delta_{r}H^{\ominus}$ 的含义（相近领域的 A1、A2、A3），也需要掌握数学上微分的含义（较远领域的 B1）。如果没有前置先修的记忆基础，硬背公式效率并不高。

   所以本人往往喜欢将一些问答卡片中存在必须先修的内容，拆分至父牌组下的多个子牌组，先对子牌组进行复习再对父牌组进行复习。尚不明确是否会扰乱间隔记忆算法。但对我而言，是希望自动化掉这一个过程的。

4. 本人偏好 Obsidian 的使用体验，习惯 Markdown + LaTeX 编辑资料，其双链想法也非常好。本人往往喜欢将资料先在 Obsidian 中整理好，得到最简的适合记忆的单元，才将其内容抽取出来到 Anki 中制作卡片。Obsidian 的确有渐进阅读的插件，然而并不太贴合本人的使用习惯，Obsidian 本身也存在不适合渐进阅读的实用环境，*同时，md文件也难以管理巨大的内容库*。故本人也希望能有好的知识联动机制来辅助构建知识体系与便于 Anki 制卡，并且优化大规模笔记下的性能。

5. 本人不习惯 [SuperMemo](https://supermemo.guru/wiki/SuperMemo_Guru) 的使用，但受到其 [渐进阅读](https://www.yuque.com/supermemo/wiki/incremental_learning)和**问答卡片如何进行加工**的启发，希望能够将其融入到学习过程中。

6. 闲的，有意思，想在尝试中学习相关流程和知识。

基于此，所以本人希望能够借助 Vibe Coding 尝试解决上述问题。

## 如何使用？

请详见 [使用手册(Markdown)](docs/manual/README.md) · [使用手册(HTML)](https://rikanipah.github.io/kasaneri/manual/)。

## 存在的问题

- 待办算法并不是最优解。
- 强行对 FSRS 算法进行了杂合，先修功能可能会影响 FSRS 算法。
- 对于界面的编辑体验并不友好，也可能存在大量 BUG ！！！本人也不具备经验去精细打磨用户体验，只能依据本人在使用过程中不断修改优化，增加新的功能。
- 同步可能存在未知错误。
- 等等。

## 需要帮助

如果您在使用过程中遇到了问题，或是有更好的想法，欢迎在 [Issues](https://github.com/rikanipah/kasaneri/issues) 中提出。

反馈 BUG 时，希望能附上使用的系统和软件版本、出现问题前的操作步骤，以及实际发生的情况。如果是使用上的建议，欢迎您说说平时是怎样阅读、制卡和复习的，在哪一步觉得不方便。

感谢您愿意花时间试用，也感谢您的宝贵意见。
