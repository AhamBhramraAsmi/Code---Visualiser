from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel
from trace_engine import run_traced_code

app = FastAPI()  # yeh hamara server object hai

# yeh batata hai ki kaunse "origins" (frontend addresses) allowed hain baat karne ke liye
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],  # abhi ke liye "*" matlab sabko allow karo (development ke liye theek hai)
    allow_methods=["*"],
    allow_headers=["*"],
)

# yeh batata hai ki frontend se aane wale data ka shape kaisa hoga
class CodeRequest(BaseModel):
    code: str

@app.post("/visualize")
def visualize_code(request: CodeRequest):
    result = run_traced_code(request.code)
    return {"execution_log": result}