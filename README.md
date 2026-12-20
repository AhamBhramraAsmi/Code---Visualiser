# Code Visualiser

An interactive Python code visualiser that demonstrates program execution step by step.

**Tech stack:** React, JavaScript, Python, FastAPI, Pydantic

## Highlights

- Visualises variable creation and value changes during execution.
- Demonstrates conditional statements and loops.
- Displays function calls and the call stack.
- Supports step-by-step execution with play, pause and replay.
- Shows program output and execution errors.
- Uses Python AST and tracing to track program execution.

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
