# Code Visualiser

An interactive Python code visualizer that demonstrates program execution step by step.

**Tech Stack:** React, JavaScript, Python, FastAPI, Pydantic.

## Highlights

- Visualizes variable creation and value changes during execution.
- Demonstrates conditional statements and loops.
- Displays function calls and call stack.
- Supports step-by-step execution, play, pause and replay.
- Shows program output and execution errors.
- Uses Python AST and tracing to track program execution.

## How to run

**Backend:**

    cd "C:\CODE VISUALIZED"
    pip install fastapi uvicorn pydantic
    uvicorn server:app --reload

**Frontend:**

    cd frontend
    npm install
    npm run dev

Open the local URL provided by Vite in your browser.
