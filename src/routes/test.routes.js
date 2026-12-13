const express=require("express");
const {auth}=require("../middleware/auth");
const allowRoles=require("../middleware/roles");
const c=require("../controllers/test.controller");
const multer=require("multer");
const router=express.Router();
const legacyDocUpload=multer({
  storage:multer.memoryStorage(),
  limits:{fileSize:20*1024*1024,files:1},
  fileFilter:(req,file,done)=>{
    if(!/\.doc$/i.test(file.originalname)) {
      return done(new Error("Only legacy .doc files can be processed here"));
    }
    return done(null,true);
  },
});
function uploadLegacyDoc(req,res,next) {
  legacyDocUpload.single("file")(req,res,(error)=>{
    if(error) {
      const status=error.code==="LIMIT_FILE_SIZE" ? 413 : 400;
      return res.status(status).json({
        success:false,
        message:error.code==="LIMIT_FILE_SIZE"
          ? "File exceeds the 20 MB import limit"
          : error.message,
      });
    }
    return next();
  });
}
router.post("/drafts",auth,allowRoles("INSTITUTE_ADMIN"),c.saveInstituteTestDraft);
router.put("/drafts/:id",auth,allowRoles("INSTITUTE_ADMIN"),c.saveInstituteTestDraft);
router.post("/",auth,allowRoles("INSTITUTE_ADMIN"),c.createTest);
router.get("/manage",auth,allowRoles("INSTITUTE_ADMIN"),c.listInstituteTests);
router.get("/manage/:id",auth,allowRoles("INSTITUTE_ADMIN"),c.getInstituteTest);
router.get("/question-bank",auth,allowRoles("INSTITUTE_ADMIN"),c.listInstituteQuestionBank);
router.post("/question-import/duplicates",auth,allowRoles("INSTITUTE_ADMIN"),c.checkQuestionImportDuplicates);
router.post("/question-bank/import",auth,allowRoles("INSTITUTE_ADMIN"),c.importApprovedQuestionBankItems);
router.post("/question-import/doc",auth,allowRoles("INSTITUTE_ADMIN"),uploadLegacyDoc,c.extractLegacyDoc);
router.get("/manage/:id/students",auth,allowRoles("INSTITUTE_ADMIN"),c.listAssignedTestStudents);
router.delete("/:id/items/:itemId",auth,allowRoles("INSTITUTE_ADMIN"),c.deleteInstituteTestItem);
router.put("/:id",auth,allowRoles("INSTITUTE_ADMIN"),c.updateInstituteTest);
router.delete("/:id",auth,allowRoles("INSTITUTE_ADMIN"),c.deleteInstituteTest);
router.get("/toppers/latest",auth,allowRoles("INSTITUTE_ADMIN"),c.latestToppers);
router.patch("/:id/deactivate",auth,allowRoles("INSTITUTE_ADMIN"),c.deactivateTest);
router.get("/my",auth,allowRoles("STUDENT"),c.getStudentTests);
router.get("/:id/result",auth,allowRoles("STUDENT"),c.getStudentTestResult);
router.post("/:id/start",auth,allowRoles("STUDENT"),c.startTest);
router.get("/:id",auth,allowRoles("STUDENT"),c.getTestForStudent);
router.post("/:id/submit",auth,allowRoles("STUDENT"),c.submitTest);
module.exports=router;
