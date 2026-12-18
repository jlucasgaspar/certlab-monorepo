# Certlab 🧪

**Learn. Practice. Experiment. Get Certified.**

Certlab is a gamified learning platform that helps developers prepare for technical certifications through short interactive questions, practical scenarios and a personal learning path. Think of it as **Duolingo for technical certifications**.

## 🎯 Purpose

Make certification study engaging and effective. Instead of long courses and static question banks, people learn by answering, making mistakes and reinforcing what they missed over time. The goal is real understanding and the confidence to pass, not memorized answers.

## 🚀 MVP scope

- **First catalog:** cloud certifications (AWS, Google Cloud, Microsoft Azure). The first exam built end to end is **AWS Certified Cloud Practitioner (CLF-C02)**. Other domains (AI, DevOps, Kubernetes, security, programming) can follow.
- **Structure:** Certification → Laboratories (one topic each) → Exercises.
- **Question kinds:** multiple choice, choose two, sequence, match pairs, complete the code, exam scenario and diagram ([design.md §4.3](design.md#43-data-model-draft)).
- **Learning loop:** a wrong answer returns at the end of the lab, misses go to the Errata for a Retest, and an explanation follows every answer. Spaced repetition and adaptive learning come after the MVP ([design.md §11](design.md#11-learning-engine)).
- **Gamification:** XP, levels, daily streaks and visible progress along a lab trail.
- **Identity:** mobile-first, scientific and experimental, with the Cloud Atom mascot. Playful but sophisticated.
- **Languages:** the interface in English (source and fallback) and Brazilian Portuguese; certification content may stay in its source language.

## 💡 Guiding principles

1. **Learn by doing:** interactive exercises over passive content.
2. **Reinforce knowledge:** repetition and review for long-term retention.
3. **Make progress visible:** every session moves a clear progression.
4. **Security first:** security and reliability from the first commit.
5. **Automate intelligently:** AI agents write and review code, with a human approving every change.
6. **Document as you go:** decisions become ADRs, and lessons can become articles.
7. **Start simple, evolve continuously:** no complexity before the product justifies it.

The original research backlog is archived in Linear under `Produto e pesquisa`, and the longer earlier version of this page is in the Git history. New research topics are tracked as issues.
