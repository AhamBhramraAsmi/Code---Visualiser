# Code Visualiser

An interactive Python code visualiser that shows how code behaves step by step, as you type it, without needing to run it.

**Tech stack:** React, JavaScript, Python, FastAPI, Pydantic

## How it works

- The frontend sends what you type to the backend through an API.
- The backend analyses the code (Python AST and tracing) and tells the frontend which visual reaction to play.
- The frontend animates each step; you can play, pause and replay the animation.

## Highlights

- Visualises variable creation and value changes.
- Demonstrates conditional statements and loops.
- Displays function calls and the call stack.
- Step-by-step animation with play, pause and replay.
- Highlights incorrect logic separately.

## About this project

The design and logic are my own; parts of the code were AI-assisted.

## How to run

**Backend**

```
pip install fastapi uvicorn pydantic
uvicorn server:app --reload
```

**Frontend**

```
cd frontend
npm install
npm run dev
```

Open the local URL printed by Vite in your browser.
