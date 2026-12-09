# 📑 CV LaTeX — Astrid-Aurélien NKUMBE ENONGENE

Ce répertoire contient l'ensemble des sources LaTeX organisées en sous-répertoires par modèle source.

## 📂 Structure des Modèles LaTeX

```text
latex/
├── vidushi-wahal-cv/           # Modèle 1 : Source Overleaf "Vidushi Wahal's CV"
│   ├── cv.tex                 # Source LaTeX unique
│   └── cv.pdf                 # PDF compilé (2 pages)
│
├── customised-curve-cv/       # Modèle 2 : Source "A Customised CurVe CV" (LianTze Lim)
│   ├── cv-llt.tex             # Point d'entrée principal
│   ├── settings.sty           # Fichier de styles & thèmes TikZ/FontAwesome
│   ├── employment.tex         # Rubrique Expériences Professionnelles
│   ├── skills.tex             # Rubrique Compétences Techniques
│   ├── projects.tex          # Rubrique Projets & Ingénierie Pédagogique
│   ├── education.tex         # Rubrique Formations & Diplômes
│   ├── misc.tex              # Rubrique Formations dispensées, Langues & Publications
│   └── cv-llt.pdf            # PDF compilé (3 pages)
│
├── sarvesh-parab-cv/          # Modèle 3 : Source "Sarvesh Parab's Resume" (resume.cls)
│   ├── cv.tex                 # Source LaTeX principal (→ public/cv.pdf)
│   ├── resume.cls             # Fichier de classe custom resume.cls
│   └── cv.pdf                 # PDF compilé (2 pages)
│
├── cv-devops/ · cv-fullstack/ · cv-angular-laravel/ · cv-angular-python/
│                              # CV ciblés par profil (cv.tex → public/cv-<profil>.pdf)
├── dossier-de-competences/    # Dossier de compétences ESN (→ public/dossier-de-competences.pdf)
├── en-bref/                   # Synthèse profil & vision, 2 pages (→ public/about.pdf)
│
└── lettre-de-motivation/
    ├── lettre-de-motivation-globale.tex   # Lettre générique servie par le site
    │                                      # (→ public/lettre-de-motivation-globale.pdf)
    └── lettre-de-motivation.tex           # Modèle à personnaliser par candidature :
                                           # destinataire en [placeholders], NON publié
```

> **Confidentialité** : le dépôt est public. Ne jamais committer une lettre nominative
> (entreprise, adresse, poste précis) ni un numéro de téléphone secondaire : personnaliser
> `lettre-de-motivation.tex` en local, sans committer le résultat.
> Les lettres par candidature vont dans `lettre-de-motivation/candidatures/<AAAA-MM_Entreprise_Poste>/`
> (ignoré par git) et se synchronisent avec le NAS : `make nas-push`, `make nas-pull`, `make nas-sync`, `make nas-list`
> (push/sync copient aussi dans `~/Documents/Candidatures`, `make nas-open` l'ouvre dans le Finder).

Toute la chaîne se recompile avec `yarn pdf` (`scripts/build-pdf.js`, requiert `pdflatex`).

---

## 🛠️ Compilation Locale

### 1. Modèle Overleaf Classique (`vidushi-wahal-cv`)
```bash
cd latex/vidushi-wahal-cv
pdflatex -interaction=nonstopmode cv.tex
```

### 2. Modèle CurVe Modulaire (`customised-curve-cv`)
```bash
cd latex/customised-curve-cv
pdflatex -interaction=nonstopmode cv-llt.tex
```

### 3. Modèle Resume Class (`sarvesh-parab-cv`)
```bash
cd latex/sarvesh-parab-cv
pdflatex -interaction=nonstopmode cv.tex
```

---

## ☁️ Utilisation sur Overleaf

- **Vidushi Wahal's CV** : Téléversez le fichier [cv.tex](vidushi-wahal-cv/cv.tex).
- **Customised CurVe CV** : Téléversez l'intégralité du dossier [customised-curve-cv](customised-curve-cv).
- **Sarvesh Parab's Resume** : Téléversez l'intégralité du dossier [sarvesh-parab-cv](sarvesh-parab-cv) (`cv.tex` + `resume.cls`).
